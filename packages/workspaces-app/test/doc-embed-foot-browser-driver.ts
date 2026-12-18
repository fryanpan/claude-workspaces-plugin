#!/usr/bin/env bun
/**
 * A doc ending in a tall `wide` embed whose page draws a card with two
 * buttons at its foot, opened on the real doc page in headless Chromium
 * against a real server and the real doc bundle.
 *
 * The doc carries an ask on one of its own threads, which the corner
 * buttons' widget docks as a bar across the bottom of the screen. At
 * 1180x820, 430x932 and 390x844, each in a fresh tab, the doc is scrolled to
 * its end and the driver reads the bar, the corner buttons, the frame, and
 * the card's buttons and last line. The card's boxes come from the framed
 * page itself: it answers a `probe` message with its own rects, and the
 * frame's box is added.
 *
 * It also reads the floating lead chat button on a blank page holding only
 * that button's stylesheet and the board nav bar's `--doc-dock-h`, as on the
 * whiteboard, which loads no doc.css.
 *
 * Then, on one tab opened at 390x844 before any ask exists, it reads where
 * the scroll area ends as the bar appears, as the bar grows with no render of
 * the widget, and as the thread is resolved and the bar goes.
 *
 * Spawned by `doc-embed-foot-browser.test.ts`, which reads the JSON it prints.
 *
 * audit: no-text — every value returned comes from the running page.
 */
import { type ChildProcess, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prose } from '@claude-workspaces/core';
import * as Y from 'yjs';
import { idle, watchIdle } from '../../../scripts/browser-idle.ts';
import { Cdp, launchChrome, sleep, stopBrowser } from '../../../scripts/headless-chrome.ts';
import {
  STARTUP_TIMEOUT_MS,
  chromeLaunchArgs,
  resolveChromeBin,
} from '../../../scripts/ui-shot-lib.ts';
import { type ServerHandle, createServer } from '../../server/src/server.ts';
import { BUTTON_STYLES } from '../src/lead-chat/lead-chat-styles.ts';

export interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface FootReading {
  width: number;
  height: number;
  /** The widget's dock bar. */
  strip: Rect;
  /** The widget's round corner buttons. */
  corner: Rect[];
  /** Where the scroll area ends: the bottom of `#shell`. */
  shellBottom: number;
  frame: Rect;
  /** The card's two buttons and its last line, in page coordinates. */
  buttons: Rect[];
  lastLine: Rect;
  /** The editor's own side padding, which a wide frame may leave. */
  padLeft: number;
  padRight: number;
}

export interface LiveStep {
  /** The dock bar's top, or null with no bar. */
  stripTop: number | null;
  stripHeight: number | null;
  shellBottom: number;
}

export interface FootResult {
  tablet: FootReading;
  /** 430x932, the house phone width, and 390x844. */
  phone: FootReading;
  phone390: FootReading;
  /** The floating lead chat button on a page with no doc.css (the
   *  whiteboard's), 430 wide, with the board nav bar's 56px reserved as
   *  `--doc-dock-h`: the button's bottom edge and the viewport height. */
  floatNoDocCss: { bottom: number; height: number };
  live: { before: LiveStep; shown: LiveStep; wrapped: LiveStep; gone: LiveStep };
}

const step = (what: string): void => {
  process.stderr.write(`[doc-embed-foot-driver] ${what}\n`);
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

/** A page as tall as the frame is told, with a card pinned to its foot. */
const PAGE = `<!doctype html><html><body style="margin:0;height:100vh;background:#dde6ee">
<div id="card" style="position:absolute;left:12px;right:12px;bottom:12px;padding:8px;background:#fff;border:1px solid #445">
<p style="margin:0 0 8px">Riverbend side streets</p>
<button id="prev" style="min-height:44px">Prev</button> <button id="next" style="min-height:44px">Next</button>
<p id="last" style="margin:8px 0 0">Two of eight</p></div>
<script>
parent.postMessage({ type: 'sfworks:height', height: 900 }, '*');
addEventListener('message', (ev) => {
  if (ev.data?.type !== 'probe') return;
  const r = (el) => { const b = el.getBoundingClientRect(); return { left: b.left, top: b.top, right: b.right, bottom: b.bottom }; };
  parent.postMessage({ type: 'probe-rects', buttons: [r(prev), r(next)], lastLine: r(last) }, '*');
});
</script></body></html>`;

const DOC = `# Riverbend traffic

A short note.

::html{src="map/index.html" wide}
`;

const PHRASE = 'A short note';
const SHORT = 'Keep the detour cap?';
const LONG =
  'Should the Riverbend convenience map apply the detour cap from part one to every figure, including the Saltmarsh side streets?';

/** Every box this file reads, once the frame has its height and the dock is drawn. */
const READ = `(async () => {
  const box = (el) => {
    const b = el.getBoundingClientRect();
    return { left: b.left, top: b.top, right: b.right, bottom: b.bottom };
  };
  const ed = document.querySelector('#editor');
  const frame = document.querySelector('#editor .board-embed.is-wide iframe');
  const w = document.querySelector('claude-feedback-widget');
  const bar = w && w.shadowRoot && w.shadowRoot.querySelector('.cw-dock');
  if (!ed || !frame || !bar || frame.getBoundingClientRect().height < 800) return null;
  ed.scrollTop = ed.scrollHeight;
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const probe = await new Promise((resolve) => {
    const on = (ev) => {
      if (ev.source !== frame.contentWindow || ev.data?.type !== 'probe-rects') return;
      removeEventListener('message', on);
      resolve(ev.data);
    };
    addEventListener('message', on);
    frame.contentWindow.postMessage({ type: 'probe' }, '*');
    setTimeout(() => resolve(null), 2000);
  });
  if (!probe) return null;
  const f = frame.getBoundingClientRect();
  const dx = f.left + frame.clientLeft;
  const dy = f.top + frame.clientTop;
  const shift = (r) => ({ left: r.left + dx, top: r.top + dy, right: r.right + dx, bottom: r.bottom + dy });
  const corner = [...w.shadowRoot.querySelectorAll('button.fab, button.fab-list, button.fab-mic')]
    .filter((b) => b.offsetWidth > 0)
    .map(box);
  const cs = getComputedStyle(ed);
  return {
    width: innerWidth,
    height: innerHeight,
    strip: box(bar),
    corner,
    shellBottom: document.querySelector('#shell').getBoundingClientRect().bottom,
    frame: box(frame),
    buttons: probe.buttons.map(shift),
    lastLine: shift(probe.lastLine),
    padLeft: parseFloat(cs.paddingLeft),
    padRight: parseFloat(cs.paddingRight),
  };
})()`;

const LIVE = `(() => {
  const w = document.querySelector('claude-feedback-widget');
  const bar = w && w.shadowRoot && w.shadowRoot.querySelector('.cw-dock');
  const b = bar ? bar.getBoundingClientRect() : null;
  return {
    stripTop: b ? b.top : null,
    stripHeight: b ? b.height : null,
    shellBottom: document.querySelector('#shell').getBoundingClientRect().bottom,
  };
})()`;

let browser: { proc: ChildProcess; profile: string; port: number } | undefined;

async function openTab(port: number, url: string, width: number, height: number): Promise<Cdp> {
  const made = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' });
  const target = (await made.json()) as { webSocketDebuggerUrl: string };
  const tab = await Cdp.connect(target.webSocketDebuggerUrl);
  await tab.send('Page.enable');
  await watchIdle(tab);
  await tab.send('Runtime.enable');
  await tab.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: width <= 500,
  });
  await tab.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `try { localStorage.setItem('feedback-user-name', 'Alice'); } catch {}`,
  });
  const loaded = tab.once('Page.loadEventFired');
  await tab.send('Page.navigate', { url });
  await loaded;
  return tab;
}

/** Two equal readings with the page idle between them: the layout has
 *  stopped moving. */
async function settled<T>(tab: Cdp, what: string, read: () => Promise<T | null>): Promise<T> {
  let last = '';
  return until(what, async () => {
    const r = await read();
    if (!r) return null;
    const now = JSON.stringify(r);
    const same = now === last;
    last = now;
    if (!same) await idle(tab, 300);
    return same ? r : null;
  });
}

async function readFoot(port: number, url: string, width: number, height: number) {
  const tab = await openTab(port, url, width, height);
  try {
    return await settled(
      tab,
      `the foot at ${width}x${height}`,
      async () => (await tab.evaluate(READ)) as FootReading | null,
    );
  } finally {
    tab.close();
  }
}

/**
 * The lead chat button floated at the foot of a page that loads styles.css
 * alone, as the whiteboard does, where the board nav bar's height is
 * `--doc-dock-h` (server/src/board-host-nav.ts) and `--doc-foot-h` is never
 * defined. The button's own stylesheet, in its own shadow root.
 */
async function readFloat(port: number): Promise<{ bottom: number; height: number }> {
  const tab = await openTab(port, 'about:blank', 430, 932);
  try {
    return (await tab.evaluate(`(async () => {
      // A phone-width viewport, as the app's pages declare one.
      const meta = document.createElement('meta');
      meta.name = 'viewport';
      meta.content = 'width=device-width, initial-scale=1';
      document.head.append(meta);
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      document.documentElement.style.setProperty('--doc-dock-h', '56px');
      const host = document.createElement('div');
      host.dataset.placement = 'float';
      const root = host.attachShadow({ mode: 'open' });
      const style = document.createElement('style');
      style.textContent = ${JSON.stringify(BUTTON_STYLES)};
      const button = document.createElement('button');
      root.append(style, button);
      document.body.append(host);
      return { bottom: host.getBoundingClientRect().bottom, height: innerHeight };
    })()`)) as { bottom: number; height: number };
  } finally {
    tab.close();
  }
}

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'doc-embed-foot-'));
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
    writeFileSync(join(docDir, 'map', 'index.html'), PAGE);
    handle = createServer({
      port: 0,
      dataDir: join(dir, 'data'),
      markdownAppDistDir: appDist,
      requireSignInToWrite: false,
    });
    const base = `http://127.0.0.1:${handle.port}`;
    const send = async (path: string, payload: unknown) => {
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
      (await send('/workspaces', { name: 'Riverbend', author })) as { workspace: { id: string } }
    ).workspace.id;

    /** A bound doc, and a way to file an ask on its own text. */
    const makeDoc = async (name: string) => {
      writeFileSync(join(docDir, `${name}.md`), DOC);
      const docId = String(
        (
          await send(`/workspaces/${ws}/docs`, {
            docId: name,
            type: 'markdown',
            sourceUrl: join(docDir, `${name}.md`),
          })
        ).docId,
      );
      const url = `${base}/workspaces/${ws}/docs/${docId}`;
      await fetch(url);
      const ydoc = await until(
        'the doc in memory',
        async () => handle?.docStore.get(docId)?.ydoc ?? null,
      );
      const ask = async (headline: string) => {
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
        const made = (await send(`/workspaces/${ws}/docs/${docId}/threads`, {
          author,
          text: 'A question about the map.',
          anchor: {
            kind: 'text-range',
            startRel: rel(at),
            endRel: rel(at + PHRASE.length),
            snippet: { text: PHRASE },
          },
          review: {
            shape: 'decision',
            headline,
            options: [
              { id: 'o-yes', label: 'Yes' },
              { id: 'o-no', label: 'No' },
            ],
          },
        })) as { thread: { id: string } };
        return { threadId: made.thread.id };
      };
      return { docId, url, ask };
    };

    const read = await makeDoc('traffic');
    await read.ask(LONG);
    const live = await makeDoc('traffic-live');

    const b = await launchChrome(
      resolveChromeBin(undefined),
      (profile) => chromeLaunchArgs({ width: 1180, height: 820 }, profile),
      STARTUP_TIMEOUT_MS,
      `doc-embed-foot-${process.pid}`,
      (started) => {
        browser = started;
      },
    );
    step('read at 1180x820');
    const tablet = await readFoot(b.port, read.url, 1180, 820);
    step('read at 430x932');
    const phone = await readFoot(b.port, read.url, 430, 932);
    step('read at 390x844');
    const phone390 = await readFoot(b.port, read.url, 390, 844);
    step('the floating lead chat on a page with no doc.css');
    const floatNoDocCss = await readFloat(b.port);

    step('live: open with no ask, then file it, grow its bar and resolve it');
    const tab = await openTab(b.port, live.url, 390, 844);
    try {
      const readLive = async () => (await tab.evaluate(LIVE)) as LiveStep;
      // The doc has drawn: its frame has the height its page asked for.
      await until('the live doc drawn', async () =>
        (await tab.evaluate(
          `(document.querySelector('#editor .board-embed iframe')?.getBoundingClientRect().height ?? 0) > 800`,
        ))
          ? true
          : null,
      );
      const before = await settled(tab, 'no bar', async () => readLive());
      const filed = await live.ask(SHORT);
      const shown = await settled(tab, 'the bar shown', async () => {
        const s = await readLive();
        return s.stripTop === null ? null : s;
      });
      // The bar grows with no render of the widget, as a headline that
      // rewraps on a rotation does: a taller floor drawn into its shadow root.
      await tab.evaluate(`(() => {
        const s = document.createElement('style');
        s.textContent = '.cw-dock-item { min-height: 96px; }';
        document.querySelector('claude-feedback-widget').shadowRoot.append(s);
      })()`);
      const wrapped = await settled(tab, 'the bar drawn taller', async () => {
        const s = await readLive();
        return s.stripHeight !== null && s.stripHeight !== shown.stripHeight ? s : null;
      });
      await send(`/workspaces/${ws}/docs/${live.docId}/threads/${filed.threadId}/resolve`, {
        author,
      });
      const gone = await settled(tab, 'the bar gone', async () => {
        const s = await readLive();
        return s.stripTop === null ? s : null;
      });
      const result: FootResult = {
        tablet,
        phone,
        phone390,
        floatNoDocCss,
        live: { before, shown, wrapped, gone },
      };
      process.stdout.write(`\n${JSON.stringify(result)}\n`);
    } finally {
      tab.close();
    }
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
await main();
process.exit(0);
