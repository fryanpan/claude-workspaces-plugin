#!/usr/bin/env bun
/**
 * Typing into a bound `.mdx` that carries three `<StreetMap>` tags and 100
 * comment threads (39 open, one of them an ask the corner buttons dock as a
 * bar), on the real doc page in headless Chromium at 1180x820 against a real
 * server and the real doc bundle.
 *
 * The driver places the caret at the end of the last paragraph and types keys
 * one at a time through CDP, as a person does, then reads what the page did
 * for them:
 *
 *   - how many times anything asked `document.elementsFromPoint`, which the
 *     corner buttons' widget calls three times to measure the page's own
 *     bottom bar, forcing a layout each time;
 *   - how many DOM mutations the page made outside the text being edited
 *     and outside the widget's own chrome, each of which the widget's
 *     observers answer with a measure or a re-render;
 *   - the renderer's style recalculations and layouts (CDP Performance);
 *   - each key's time from its event to the first frame after it, read as a
 *     task queued from that frame. The Event Timing API is not used: under
 *     headless Chromium a key whose frame changed only the editor reported a
 *     duration that grew by the gap between keys, with every frame drawn.
 *
 * `--app <dir>` serves an already-built doc bundle instead of building one,
 * so bundles can be compared; `--keys <n>` types n keys (20 by default);
 * `--profile <file>` writes a CPU profile of the typing.
 *
 * No request leaves the machine: a tile from the basemap's listed origin is
 * answered with a small PNG and every other origin is refused.
 *
 * Spawned by `doc-typing-cost-browser.test.ts`, which reads the JSON it
 * prints.
 *
 * audit: no-text — every value returned comes from the running page.
 */
import { type ChildProcess, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prose } from '@claude-workspaces/core';
import { BASEMAPS } from '@claude-workspaces/core/map-basemaps';
import * as Y from 'yjs';
import { Cdp, launchChrome, sleep, stopBrowser } from '../../../scripts/headless-chrome.ts';
import {
  STARTUP_TIMEOUT_MS,
  chromeLaunchArgs,
  resolveChromeBin,
} from '../../../scripts/ui-shot-lib.ts';
import { type ServerHandle, createServer } from '../../server/src/server.ts';
import { tinyPng } from '../../server/test/tiny-png.ts';

export interface TypingReading {
  keys: number;
  /** Whether the typed words reached the editor. */
  typed: boolean;
  /** Whether the widget drew its dock bar for the ask. */
  dock: boolean;
  /** Calls to `document.elementsFromPoint` while the keys were typed. */
  hitTests: number;
  /** DOM mutations outside the editor's text and the widget's chrome: the
   *  total, and every kind and element with its count, most frequent first. */
  chromeMutations: number;
  mutations: Array<[string, number]>;
  /** Times the widget re-rendered its threads while the keys were typed. */
  threadRenders: number;
  recalcStyleCount: number;
  layoutCount: number;
  /** Each key's time to the first frame after it, in ms, sorted. */
  keyToFrameMs: number[];
}

const step = (what: string): void => {
  process.stderr.write(`[doc-typing-cost-driver] ${what}\n`);
};

async function until<T>(what: string, read: () => Promise<T | null>, ms = 60_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await read();
    if (v !== null && v !== undefined) return v;
    await sleep(100);
  }
  throw new Error(`never happened: ${what}`);
}

const PLACES = ['Harborlight', 'Riverbend', 'Saltmarsh'];
const THREADS = 100;
const OPEN = 39;
const TYPED = 'riverbend notes typed here ';
const CARET_TEXT = 'The caret paragraph sits here';

function streetMap(i: number): string {
  const markers = Array.from({ length: 12 }, (_, k) => ({
    lat: 37.76 + ((k * 7 + i) % 40) / 1000,
    lng: -122.44 + ((k * 11 + i) % 50) / 1000,
    label: `${PLACES[k % 3]} hall ${k + 1}`,
  }));
  const points = Array.from({ length: 400 }, (_, k) => ({
    lat: 37.76 + ((k * 13 + i) % 400) / 10_000,
    lng: -122.44 + ((k * 17 + i) % 500) / 10_000,
    category: ['Noise', 'Litter', 'Lighting'][k % 3],
  }));
  return `<StreetMap title="${PLACES[i % 3]} map ${i + 1}" basemap="osm" rings={[150, 300]} markers={${JSON.stringify(markers)}} points={${JSON.stringify(points)}} />`;
}

/** Note n's phrase, which thread n is anchored to. */
const phrase = (n: number): string => `${PLACES[n % 3]} point ${n + 1}`;

function buildDoc(): string {
  const out = ['# Harborlight review', ''];
  for (let n = 0; n < THREADS; n++) {
    if (n % 34 === 0) out.push(`## Section ${n / 34 + 1}`, '', streetMap(n / 34), '');
    out.push(`${phrase(n)} is a note about the corridor and its crossings, kept short.`, '');
  }
  out.push(`${CARET_TEXT} at the end of the notes.`, '');
  return out.join('\n');
}

/** Installed before the page's own scripts. Counting starts when the driver
 *  sets `__cwOn`, after the page has drawn and the caret is placed. */
const PROBE = `(() => {
  try { localStorage.setItem('feedback-user-name', 'Alice'); } catch {}
  window.__cwOn = false;
  window.__cwHits = 0;
  window.__cwMut = {};
  window.__cwFrames = [];
  window.__cwRenders = 0;
  // When the page last changed its chrome, counting or not: the driver waits
  // for a quiet spell after load before it starts the keys.
  window.__cwLast = 0;
  const hit = Document.prototype.elementsFromPoint;
  Document.prototype.elementsFromPoint = function (...a) {
    if (window.__cwOn) window.__cwHits++;
    return hit.apply(this, a);
  };
  const own = (el) => !!el?.closest('claude-feedback-widget, [data-feedback-widget]');
  addEventListener('DOMContentLoaded', () => {
    new MutationObserver((recs) => {
      for (const r of recs) {
        const el = r.target.nodeType === 1 ? r.target : r.target.parentElement;
        if (!el || el.isContentEditable || own(el)) continue;
        window.__cwLast = performance.now();
        if (!window.__cwOn) continue;
        const k = r.type + ':' + (r.attributeName || '') + ' ' + el.tagName.toLowerCase() +
          (el.id ? '#' + el.id : '') + (el.classList.length ? '.' + el.classList[0] : '');
        window.__cwMut[k] = (window.__cwMut[k] || 0) + 1;
      }
    }).observe(document.documentElement, {
      subtree: true, childList: true, attributes: true,
      attributeFilter: ['class', 'style', 'hidden'],
    });
  });
  addEventListener('keydown', (ev) => {
    if (!window.__cwOn) return;
    const t0 = ev.timeStamp;
    requestAnimationFrame(() => setTimeout(() => window.__cwFrames.push(performance.now() - t0), 0));
  }, true);
})();`;

const PLACE_CARET = `(() => {
  const ed = document.querySelector('#editor .ProseMirror');
  if (!ed) return false;
  const p = [...ed.querySelectorAll('p')].find((el) => el.textContent.includes(${JSON.stringify(CARET_TEXT)}));
  if (!p) return false;
  p.scrollIntoView({ block: 'center' });
  ed.focus();
  const r = document.createRange();
  r.selectNodeContents(p);
  r.collapse(false);
  const s = getSelection();
  s.removeAllRanges();
  s.addRange(r);
  return true;
})()`;

let browser: { proc: ChildProcess; profile: string; port: number } | undefined;

type Metrics = { metrics: Array<{ name: string; value: number }> };
const metric = (m: Metrics, name: string): number =>
  m.metrics.find((x) => x.name === name)?.value ?? 0;

function arg(name: string): string | undefined {
  const at = process.argv.indexOf(name);
  return at === -1 ? undefined : process.argv[at + 1];
}

/** The server, the doc and its threads. Answers the doc page's address. */
async function seed(handle: ServerHandle, repo: string): Promise<string> {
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
  const author = { id: 'agent-harborlight', name: 'Harborlight notes', kind: 'agent' };
  const ws = (
    (await post('/workspaces', { name: 'Harborlight', author })) as { workspace: { id: string } }
  ).workspace.id;
  const docId = String(
    (
      await post(`/workspaces/${ws}/docs`, {
        docId: 'review',
        type: 'markdown',
        sourceUrl: join(repo, 'review.mdx'),
      })
    ).docId,
  );
  const url = `${base}/workspaces/${ws}/docs/${docId}`;
  await fetch(url);
  const ydoc = await until(
    'the doc in memory',
    async () => handle.docStore.get(docId)?.ydoc ?? null,
  );
  step(`file ${THREADS} threads, ${OPEN} left open`);
  const walk = prose.walkProse(prose.getProseFragment(ydoc));
  for (let n = 0; n < THREADS; n++) {
    const text = phrase(n);
    const at = walk.plainText.indexOf(`${text} is a note`);
    const seg = walk.segments.find((g) => at >= g.docOffset && at < g.docOffset + g.length);
    if (at < 0 || !seg) throw new Error(`no text segment holds ${text}`);
    const rel = (i: number) =>
      Array.from(
        Y.encodeRelativePosition(
          Y.createRelativePositionFromTypeIndex(seg.node, i - seg.docOffset),
        ),
      );
    const ask = n === 1;
    const made = (await post(`/workspaces/${ws}/docs/${docId}/threads`, {
      author,
      text: `A question about ${text}.`,
      anchor: {
        kind: 'text-range',
        startRel: rel(at),
        endRel: rel(at + text.length),
        snippet: { text },
      },
      ...(ask
        ? {
            review: {
              shape: 'decision',
              headline: 'Keep the detour cap?',
              options: [
                { id: 'o-yes', label: 'Yes' },
                { id: 'o-no', label: 'No' },
              ],
            },
          }
        : {}),
    })) as { thread: { id: string } };
    if (n >= OPEN) {
      await post(`/workspaces/${ws}/docs/${docId}/threads/${made.thread.id}/resolve`, { author });
    }
  }
  return url;
}

async function openPage(port: number, origin: string): Promise<Cdp> {
  const made = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' });
  const target = (await made.json()) as { webSocketDebuggerUrl: string };
  const cdp = await Cdp.connect(target.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Performance.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1180,
    height: 820,
    deviceScaleFactor: 1,
    mobile: false,
  });
  // `CW_CPU_THROTTLE=4` runs it on a slower CPU, as a loaded CI runner is.
  const throttle = Number(process.env.CW_CPU_THROTTLE ?? '');
  if (throttle > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle });
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: PROBE });
  const tileOrigins = BASEMAPS.osm?.origins ?? [];
  const tile = Buffer.from(tinyPng(232, 256, 256)).toString('base64');
  cdp.on('Fetch.requestPaused', (p) => {
    const requestId = String(p.requestId);
    const from = new URL(String((p.request as { url: string }).url)).origin;
    if (from === origin) void cdp.send('Fetch.continueRequest', { requestId });
    else if (tileOrigins.includes(from))
      void cdp.send('Fetch.fulfillRequest', {
        requestId,
        responseCode: 200,
        responseHeaders: [
          { name: 'content-type', value: 'image/png' },
          { name: 'access-control-allow-origin', value: '*' },
        ],
        body: tile,
      });
    else void cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
  });
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
  return cdp;
}

async function main(): Promise<void> {
  const keys = Number(arg('--keys') ?? 20);
  const profileOut = arg('--profile');
  const dir = mkdtempSync(join(tmpdir(), 'doc-typing-cost-'));
  let handle: ServerHandle | undefined;
  try {
    let appDist = arg('--app');
    if (!appDist) {
      step('build the doc bundle');
      appDist = join(dir, 'app');
      const built = spawnSync(
        'bun',
        ['run', join(import.meta.dirname, '..', 'scripts', 'build.ts'), '--outdir', appDist],
        { encoding: 'utf8', timeout: 120_000 },
      );
      if (built.status !== 0) throw new Error(`doc bundle build failed:\n${built.stderr}`);
    }
    const repo = join(dir, 'harborlight');
    mkdirSync(repo, { recursive: true });
    // The files route serves only what git lists, so the doc sits in a work tree.
    spawnSync('git', ['init', '-q'], { cwd: repo });
    writeFileSync(join(repo, 'review.mdx'), buildDoc());
    handle = createServer({
      port: 0,
      dataDir: join(dir, 'data'),
      markdownAppDistDir: appDist,
      requireSignInToWrite: false,
    });
    const url = await seed(handle, repo);

    const b = await launchChrome(
      resolveChromeBin(undefined),
      (profile) => chromeLaunchArgs({ width: 1180, height: 820 }, profile),
      STARTUP_TIMEOUT_MS,
      `doc-typing-cost-${process.pid}`,
      (started) => {
        browser = started;
      },
    );
    const cdp = await openPage(b.port, new URL(url).origin);
    step('open the doc at 1180x820');
    const loaded = cdp.once('Page.loadEventFired');
    await cdp.send('Page.navigate', { url });
    await loaded;
    await until('three maps and the dock bar drawn', async () =>
      (await cdp.evaluate(
        `document.querySelectorAll('#editor .mdx-map .cw-map-slot').length === 3 &&
         !!document.querySelector('claude-feedback-widget')?.shadowRoot?.querySelector('.cw-dock')`,
      ))
        ? true
        : null,
    );
    await until('the caret placed', async () => ((await cdp.evaluate(PLACE_CARET)) ? true : null));
    // Let the load's own work finish (maps, margin, a first save-state): wait
    // for half a second with no change to the page's chrome.
    await until('the page quiet after load', async () =>
      (await cdp.evaluate('performance.now() - window.__cwLast > 500')) ? true : null,
    );
    // Count the widget's thread renders from here on. The element is defined
    // by now, so its prototype can be wrapped.
    await cdp.evaluate(`(() => {
      const proto = customElements.get('claude-feedback-widget').prototype;
      const render = proto.renderThreads;
      proto.renderThreads = function (...a) {
        if (window.__cwOn) window.__cwRenders++;
        return render.apply(this, a);
      };
      window.__cwOn = true;
    })()`);
    const before = (await cdp.send('Performance.getMetrics')) as Metrics;
    if (profileOut) {
      await cdp.send('Profiler.enable');
      await cdp.send('Profiler.setSamplingInterval', { interval: 200 });
      await cdp.send('Profiler.start');
    }
    step(`type ${keys} keys`);
    for (let i = 0; i < keys; i++) {
      const ch = TYPED[i % TYPED.length] ?? 'a';
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', text: ch, key: ch });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch });
      // About eleven keys a second, a steady typist. The cadence is the
      // input, not a wait for something to happen.
      await sleep(90);
    }
    // Read once every key has drawn its frame: the burst ends inside the
    // save-state's 500ms window, so its one flip to "saved" is not counted.
    await until('a frame after every key', async () =>
      (await cdp.evaluate(`window.__cwFrames.length >= ${keys}`)) ? true : null,
    );
    if (profileOut) {
      const prof = (await cdp.send('Profiler.stop')) as { profile: unknown };
      writeFileSync(profileOut, JSON.stringify(prof.profile));
    }
    const after = (await cdp.send('Performance.getMetrics')) as Metrics;
    const page = (await cdp.evaluate(`(() => {
      window.__cwOn = false;
      return {
        hits: window.__cwHits,
        mut: window.__cwMut,
        frames: window.__cwFrames.slice(),
        renders: window.__cwRenders,
        dock: !!document.querySelector('claude-feedback-widget')?.shadowRoot?.querySelector('.cw-dock'),
        typed: document.querySelector('#editor').textContent.includes(${JSON.stringify(TYPED.slice(0, 12))}),
      };
    })()`)) as {
      hits: number;
      mut: Record<string, number>;
      frames: number[];
      renders: number;
      dock: boolean;
      typed: boolean;
    };
    const d = (name: string) => metric(after, name) - metric(before, name);
    const mutations = Object.entries(page.mut).sort((x, y) => y[1] - x[1]);
    const reading: TypingReading = {
      keys,
      typed: page.typed,
      dock: page.dock,
      hitTests: page.hits,
      chromeMutations: mutations.reduce((n, [, c]) => n + c, 0),
      mutations,
      threadRenders: page.renders,
      recalcStyleCount: d('RecalcStyleCount'),
      layoutCount: d('LayoutCount'),
      keyToFrameMs: page.frames.map(Math.round).sort((x, y) => x - y),
    };
    process.stdout.write(`\n${JSON.stringify(reading)}\n`);
    cdp.close();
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
