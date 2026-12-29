#!/usr/bin/env bun
/**
 * A doc holding two embed lines for the same page, one with `wide` and one
 * without, opened on the real doc page in headless Chromium against a real
 * server and the real doc bundle, each reading in a fresh tab of one browser:
 * 1180x820 as it opens, 1180x820 in reading-width mode (and again after the
 * editor's layout class changes with no resize), 1920x1080, and 430 wide.
 *
 * The doc carries one comment, on the wide line's own text, so its balloon
 * would sit level with the top of the wide frame.
 *
 * For each viewport it reads the boxes the browser laid out: both embeds,
 * the text column (the editor surface), the editor's full width (its content
 * box, derived from the editor's own box rather than from the variables the
 * code under test writes), the comment margin when it shows, and every
 * comment balloon.
 *
 * A second doc, long enough to scroll, has one embed far below its top. Each
 * reading there scrolls to the embed, taps it once, and says where the doc
 * then sits. Those tabs act out an on-screen keyboard, which headless
 * Chromium has none of: when the doc takes focus the visual viewport shrinks.
 *
 * One process plays one part, its only argument: `boxes` opens the first
 * doc, `taps` the second. Each has its own test file, which reads the JSON it
 * prints: `doc-wide-embed-browser.test.ts` and
 * `doc-wide-embed-taps-browser.test.ts`. Both in one run took 45-50s on CI
 * and set the slowest browser shard's time by themselves.
 *
 * audit: no-text — every value returned comes from the running page.
 */
import { type ChildProcess, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prose } from '@claude-workspaces/core';
import * as Y from 'yjs';
import { Cdp, launchChrome, sleep, stopBrowser } from '../../../scripts/headless-chrome.ts';
import {
  STARTUP_TIMEOUT_MS,
  chromeLaunchArgs,
  resolveChromeBin,
} from '../../../scripts/ui-shot-lib.ts';
import { type ServerHandle, createServer } from '../../server/src/server.ts';

export interface Box {
  left: number;
  right: number;
  width: number;
}

export interface WideEmbedViewport {
  width: number;
  height: number;
  /** The `wide` embed's box, and its frame's. */
  wide: Box;
  wideFrame: Box;
  /** The embed without `wide`, and its frame's. */
  plain: Box;
  plainFrame: Box;
  /** The text column: the editor surface. */
  column: Box;
  /** The editor's full width: its content box. */
  area: Box;
  /** The comment margin, or null when it is not showing. */
  margin: Box | null;
  /** Every comment balloon's top and bottom, and its left edge. */
  balloons: Array<{ top: number; bottom: number; left: number }>;
  /** The wide frame's top and bottom. */
  wideSpan: { top: number; bottom: number };
  /** The page's own scroll width, which exceeds the viewport if anything overflows. */
  scrollWidth: number;
}

/** What the `boxes` part prints. */
export interface WideEmbedReading {
  tablet: WideEmbedViewport;
  tabletReading: WideEmbedViewport;
  laptop: WideEmbedViewport;
  /** 1180x820 in reading width, after `#editor` loses its `redline-layout`
   *  class with no resize, as when the margin mounts or unmounts
   *  (markup-margin.ts): the layout goes from grid to block, which moves the
   *  column without changing the size of anything observed. */
  tabletSwitched: WideEmbedViewport;
  phone: WideEmbedViewport;
}

/** What the `taps` part prints. */
export interface EmbedTapReading {
  taps: {
    mouseMiddle: TapReading;
    mouseHint: TapReading;
    touchMiddle: TapReading;
    touchHint: TapReading;
  };
  /** The control: a tap on a paragraph, which is meant to focus the doc. */
  proseTap: TapReading;
}

export interface TapReading {
  /** The doc's scroll position before the tap and once it settled after. */
  before: number;
  after: number;
  /** The embed answers to the pointer. */
  active: boolean;
  /** The doc's own editing surface holds focus. */
  docFocused: boolean;
}

const step = (what: string): void => {
  process.stderr.write(`[doc-wide-embed-driver] ${what}\n`);
};

async function until<T>(what: string, read: () => Promise<T | null>, ms = 40_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await read();
    if (v !== null && v !== undefined) return v;
    await sleep(100);
  }
  throw new Error(`never happened: ${what}`);
}

const PAGE = '<!doctype html><html><body><h1>Riverbend side streets</h1></body></html>';

const DOC = `# Riverbend traffic

A short note.

::html{src="map/index.html" wide}

Between the two.

::html{src="map/index.html"}

Closing words.
`;

const FILLER = Array.from({ length: 40 }, (_, i) => `Alice counted cars on block ${i + 1}.`);
const LONG_DOC = `# Riverbend counts

${FILLER.join('\n\n')}

::html{src="map/index.html"}

${FILLER.join('\n\n')}
`;

/** The text the comment is on: part of the wide line itself. */
const PHRASE = 'map/index.html';

/** Reads every box once the editor has drawn both frames and measured its area. */
const READ = `(() => {
  const ed = document.querySelector('#editor');
  const pm = document.querySelector('#editor > .ProseMirror');
  const wraps = [...document.querySelectorAll('#editor > .ProseMirror .board-embed')];
  if (!ed || !pm || wraps.length !== 2) return null;
  if (!ed.style.getPropertyValue('--doc-area-w')) return null;
  const box = (el) => {
    const r = el.getBoundingClientRect();
    return { left: r.left, right: r.right, width: r.width };
  };
  const wide = wraps.find((w) => w.classList.contains('is-wide'));
  const plain = wraps.find((w) => !w.classList.contains('is-wide'));
  if (!wide || !plain) return null;
  const cs = getComputedStyle(ed);
  const er = ed.getBoundingClientRect();
  const left = er.left + ed.clientLeft + parseFloat(cs.paddingLeft);
  const right = er.left + ed.clientLeft + ed.clientWidth - parseFloat(cs.paddingRight);
  const m = document.querySelector('#editor > .markup-margin');
  const margin = m && getComputedStyle(m).display !== 'none' ? box(m) : null;
  const balloons = margin
    ? [...m.querySelectorAll('.cw-balloon')].map((b) => {
        const r = b.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom, left: r.left };
      })
    : [];
  // With the margin showing, wait for the comment's balloon to be drawn.
  if (margin && balloons.length === 0) return null;
  const wr = wide.getBoundingClientRect();
  return {
    width: innerWidth,
    height: innerHeight,
    wide: box(wide),
    wideFrame: box(wide.querySelector('iframe')),
    plain: box(plain),
    plainFrame: box(plain.querySelector('iframe')),
    column: box(pm),
    area: { left, right, width: right - left },
    margin,
    balloons,
    wideSpan: { top: wr.top, bottom: wr.bottom },
    scrollWidth: document.documentElement.scrollWidth,
  };
})()`;

let browser: { proc: ChildProcess; profile: string; port: number } | undefined;

/**
 * A fresh tab at `url`, sized to the viewport, read once its boxes settle.
 * With `then`, that script runs in the page after the first settled read,
 * and the reading returned is the one taken once the boxes settle again.
 */
async function readAt(
  port: number,
  url: string,
  width: number,
  height: number,
  readingWidth = false,
  then?: string,
): Promise<WideEmbedViewport> {
  const made = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' });
  const target = (await made.json()) as { webSocketDebuggerUrl: string };
  const tab = await Cdp.connect(target.webSocketDebuggerUrl);
  try {
    await tab.send('Page.enable');
    await tab.send('Runtime.enable');
    await tab.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: width <= 500,
    });
    await tab.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `try {
        localStorage.setItem('feedback-user-name', 'Alice');
        localStorage.setItem('lfb.editor.width', ${JSON.stringify(readingWidth ? 'reading' : 'full')});
      } catch {}`,
    });
    const loaded = tab.once('Page.loadEventFired');
    await tab.send('Page.navigate', { url });
    await loaded;
    // Two equal reads 300ms apart: the layout has stopped moving.
    const settle = async (what: string): Promise<WideEmbedViewport> => {
      let last = '';
      return (await until(`the boxes at ${width}x${height}${what}`, async () => {
        const r = (await tab.evaluate(READ)) as WideEmbedViewport | null;
        if (!r) return null;
        const now = JSON.stringify(r);
        const settled = now === last;
        last = now;
        if (!settled) await sleep(300);
        return settled ? r : null;
      })) as WideEmbedViewport;
    };
    const first = await settle('');
    if (!then) return first;
    await tab.evaluate(then);
    return await settle(' after the switch');
  } finally {
    tab.close();
  }
}

/** While the doc holds focus, the visual viewport is 300px short. */
const KEYBOARD = `(() => {
  const vv = window.visualViewport;
  let up = false;
  Object.defineProperty(vv, 'height', { get: () => innerHeight - (up ? 300 : 0) });
  const show = (next) => {
    if (next === up) return;
    up = next;
    vv.dispatchEvent(new Event('resize'));
  };
  document.addEventListener('focusin', (e) => show(e.target.isContentEditable === true));
  document.addEventListener('focusout', () => show(false));
})()`;

type TapTarget = 'middle' | 'hint' | 'prose';

/** One tap on the long doc's embed (or the paragraph after it), in a fresh tab. */
async function tapAt(
  port: number,
  url: string,
  width: number,
  height: number,
  target: TapTarget,
): Promise<TapReading> {
  const made = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' });
  const tab = await Cdp.connect(
    ((await made.json()) as { webSocketDebuggerUrl: string }).webSocketDebuggerUrl,
  );
  const touch = width <= 1100;
  try {
    await tab.send('Page.enable');
    await tab.send('Runtime.enable');
    await tab.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: touch,
    });
    if (touch) await tab.send('Emulation.setTouchEmulationEnabled', { enabled: true });
    await tab.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `try { localStorage.setItem('feedback-user-name', 'Alice'); } catch {}\n${KEYBOARD}`,
    });
    await tab.send('Page.navigate', { url });
    // Scrolled so the target is mid-screen, and the same spot twice running.
    let last = '';
    const spot = await until(`the ${target} at ${width}x${height}`, async () => {
      const at = (await tab.evaluate(`(() => {
        const ed = document.querySelector('#editor');
        const pm = document.querySelector('#editor > .ProseMirror');
        const wrap = pm?.querySelector('.board-embed');
        if (!ed || !pm?.isContentEditable || !wrap) return null;
        const el = ${JSON.stringify(target)} === 'hint' ? wrap.querySelector('.board-embed-hint')
          : ${JSON.stringify(target)} === 'prose' ? wrap.nextElementSibling : wrap;
        const mid = (e) => { const r = e.getBoundingClientRect(); return r.top + r.height / 2; };
        const off = mid(el) - innerHeight / 2;
        if (Math.abs(off) > 2) ed.scrollTop += off;
        const r = el.getBoundingClientRect();
        const x = ${JSON.stringify(target)} === 'prose' ? r.left + 20 : r.left + r.width / 2;
        return { x, y: r.top + r.height / 2, scroll: ed.scrollTop };
      })()`)) as { x: number; y: number; scroll: number } | null;
      if (!at) return null;
      const now = JSON.stringify(at);
      const settled = now === last;
      last = now;
      if (!settled) await sleep(300);
      return settled ? at : null;
    });
    if (touch) {
      await tab.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x: spot.x, y: spot.y }],
      });
      await tab.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } else {
      for (const type of ['mousePressed', 'mouseReleased']) {
        await tab.send('Input.dispatchMouseEvent', {
          type,
          x: spot.x,
          y: spot.y,
          button: 'left',
          clickCount: 1,
        });
      }
    }
    // Past the page's own 500ms wait for a keyboard, after which it scrolls
    // to the caret (edit-viewport.ts).
    await sleep(1_000);
    const end = (await tab.evaluate(`(() => ({
      after: document.querySelector('#editor').scrollTop,
      active: document.querySelector('.board-embed').classList.contains('is-active'),
      docFocused: document.activeElement === document.querySelector('#editor > .ProseMirror'),
    }))()`)) as Omit<TapReading, 'before'>;
    return { before: spot.scroll, ...end };
  } finally {
    tab.close();
  }
}

/** The `boxes` part: the two-embed doc at every size. */
async function readBoxes(port: number, url: string): Promise<WideEmbedReading> {
  step('read at 1180x820');
  const tablet = await readAt(port, url, 1180, 820);
  step('read at 1180x820, reading width');
  const tabletReading = await readAt(port, url, 1180, 820, true);
  step('read at 1180x820, reading width, margin layout class removed');
  const tabletSwitched = await readAt(
    port,
    url,
    1180,
    820,
    true,
    `document.querySelector('#editor').classList.remove('redline-layout')`,
  );
  step('read at 1920x1080');
  const laptop = await readAt(port, url, 1920, 1080);
  step('read at 430x932');
  const phone = await readAt(port, url, 430, 932);
  return { tablet, tabletReading, laptop, tabletSwitched, phone };
}

/** The `taps` part: the long doc's embed, and the paragraph after it. */
async function readTaps(port: number, longUrl: string): Promise<EmbedTapReading> {
  step('tap the embed in the long doc');
  const taps = {
    mouseMiddle: await tapAt(port, longUrl, 1180, 820, 'middle'),
    mouseHint: await tapAt(port, longUrl, 1180, 820, 'hint'),
    touchMiddle: await tapAt(port, longUrl, 430, 932, 'middle'),
    touchHint: await tapAt(port, longUrl, 430, 932, 'hint'),
  };
  const proseTap = await tapAt(port, longUrl, 430, 932, 'prose');
  return { taps, proseTap };
}

async function main(part: 'boxes' | 'taps'): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'doc-wide-embed-'));
  let handle: ServerHandle | undefined;
  try {
    step('build the doc bundle');
    const appDist = join(dir, 'app');
    const built = spawnSync(
      'bun',
      ['run', join(import.meta.dirname, '..', 'scripts', 'build.ts'), '--outdir', appDist],
      { encoding: 'utf8', timeout: 120_000 },
    );
    if (built.status !== 0) throw new Error(`doc bundle build failed:\n${built.stderr}`);
    const docDir = join(dir, 'riverbend');
    mkdirSync(join(docDir, 'map'), { recursive: true });
    // The files route serves only what git lists, so the doc sits in a work tree.
    spawnSync('git', ['init', '-q'], { cwd: docDir });
    writeFileSync(join(docDir, 'traffic.md'), DOC);
    writeFileSync(join(docDir, 'counts.md'), LONG_DOC);
    writeFileSync(join(docDir, 'map', 'index.html'), PAGE);
    handle = createServer({
      port: 0,
      dataDir: join(dir, 'data'),
      markdownAppDistDir: appDist,
      requireSignInToWrite: false,
    });
    const base = `http://127.0.0.1:${handle.port}`;
    const post = async (path: string, payload: unknown) => {
      const res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
      return (await res.json()) as Record<string, unknown>;
    };
    const author = { id: 'agent-riverbend', name: 'Riverbend notes', kind: 'agent' };
    const ws = (
      (await post('/workspaces', { name: 'Riverbend', author })) as { workspace: { id: string } }
    ).workspace.id;
    const docId = String(
      (
        await post(`/workspaces/${ws}/docs`, {
          docId: 'traffic',
          type: 'markdown',
          sourceUrl: join(docDir, 'traffic.md'),
        })
      ).docId,
    );
    const url = `${base}/workspaces/${ws}/docs/${docId}`;
    const longDoc = await post(`/workspaces/${ws}/docs`, {
      docId: 'counts',
      type: 'markdown',
      sourceUrl: join(docDir, 'counts.md'),
    });
    const longUrl = `${base}/workspaces/${ws}/docs/${String(longDoc.docId)}`;
    // A comment on the wide line's own text, anchored as the editor anchors one.
    await fetch(url);
    const ydoc = await until(
      'the doc in memory',
      async () => handle?.docStore.get(docId)?.ydoc ?? null,
    );
    const walk = prose.walkProse(prose.getProseFragment(ydoc));
    const at = walk.plainText.indexOf(PHRASE);
    const seg = walk.segments.find((g) => at >= g.docOffset && at < g.docOffset + g.length);
    if (at < 0 || !seg) throw new Error(`no text segment holds ${PHRASE}`);
    const rel = (i: number) =>
      Array.from(
        Y.encodeRelativePosition(
          Y.createRelativePositionFromTypeIndex(seg.node, i - seg.docOffset),
        ),
      );
    await post(`/workspaces/${ws}/docs/${docId}/threads`, {
      author: { id: 'known-alice', name: 'Alice', color: '#3366cc' },
      text: 'Can the map show the Saltmarsh detour too?',
      anchor: {
        kind: 'text-range',
        startRel: rel(at),
        endRel: rel(at + PHRASE.length),
        snippet: { text: PHRASE },
      },
    });

    const b = await launchChrome(
      resolveChromeBin(undefined),
      (profile) => chromeLaunchArgs({ width: 1180, height: 820 }, profile),
      STARTUP_TIMEOUT_MS,
      `doc-wide-embed-${process.pid}`,
      (started) => {
        browser = started;
      },
    );
    const reading =
      part === 'boxes' ? await readBoxes(b.port, url) : await readTaps(b.port, longUrl);
    process.stdout.write(`\n${JSON.stringify(reading)}\n`);
  } finally {
    if (browser) await stopBrowser(browser.proc, browser.profile);
    await handle?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

setTimeout(() => {
  step('gave up after 170s');
  const b = browser;
  void (b ? stopBrowser(b.proc, b.profile) : Promise.resolve()).finally(() => process.exit(3));
}, 170_000).unref();
const part = process.argv[2];
if (part !== 'boxes' && part !== 'taps') throw new Error(`no such part: ${part}`);
await main(part);
process.exit(0);
