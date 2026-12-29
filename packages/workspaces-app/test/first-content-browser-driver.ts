#!/usr/bin/env bun
/**
 * A board's and a mock's load on a phone's link, in headless Chromium against
 * a real server and the real bundles, through `throttle-relay.ts` (~9 Mbps
 * down, 150 ms round trip).
 *
 * Each run is a browser of its own: one cold load, then the same address
 * again with the browser's cache kept. A script installed before the page's
 * own stamps when the content appears — a task's row on the board, the mock
 * document parsed (`frame-ready`, the load report's own content stamp) — and
 * when each socket opened and synced; the page's resource entries give every
 * request on the same clock.
 *
 * The relay answers a connection by itself, so a new TCP connection costs no
 * trip here, and there is no TLS. A real link charges both, once per new
 * connection, so a socket opened late costs more there than this shows.
 *
 * One process plays one part, its only argument: `loads` is the loads above,
 * and `held` is a board whose socket never opens and a mock whose host page's
 * stylesheets never arrive. `FIRST_CONTENT_RUNS=<n>` sets the runs per page of
 * `loads`. Spawned by `first-content-browser.test.ts` and
 * `first-content-held-browser.test.ts`, which read the JSON it prints.
 */
import { type ChildProcess, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseAssetManifest, staticChunkClosure } from '@claude-workspaces/core/asset-manifest';
import {
  Cdp,
  launchChrome,
  pageSocketUrl,
  sleep,
  stopBrowser,
  withTimeout,
} from '../../../scripts/headless-chrome.ts';
import {
  STARTUP_TIMEOUT_MS,
  chromeLaunchArgs,
  resolveChromeBin,
} from '../../../scripts/ui-shot-lib.ts';
import { type ServerHandle, createServer } from '../../server/src/server.ts';
import { buildWidget } from '../../widget/test/frame-driver-kit.ts';
import type { FirstContentRun, HeldContentRun, PageLoad } from './first-content-reading.ts';
import { PHONE_5G, startRelay } from './throttle-relay.ts';

const RUNS = Number(process.env.FIRST_CONTENT_RUNS ?? 2);
/** Loads of a mock with the host page's stylesheets held back. */
const HELD_LOADS = 5;
/** How long a page may take before the reading says it never showed. */
const CONTENT_DEADLINE_MS = 12_000;
/** How long the browser may take to answer one call. */
const CALL_MS = 15_000;
/** Lets a load's last requests finish, so the next one finds them cached. */
const SETTLE_MS = 1_200;

const step = (what: string): void => {
  process.stderr.write(`[first-content-driver] ${what}\n`);
};

/** Installed before the page's own scripts, in the top page only. */
const PROBE = (row: string, sockets: boolean): string => `(() => {
  if (window.top !== window) return;
  try { localStorage.setItem('feedback-user-name', 'Alice'); } catch {}
  const seen = window.__cwFirst = { content: null, frameAsked: null, sockets: [], mockWidth: null };
  const look = () => {
    if (seen.content === null && document.querySelector(${JSON.stringify(row)})) {
      seen.content = performance.now();
    }
    if (seen.frameAsked === null && document.querySelector('iframe[src]')) {
      seen.frameAsked = performance.now();
    }
  };
  new MutationObserver(look).observe(document, { subtree: true, childList: true, attributes: true });
  window.addEventListener('message', (ev) => {
    if (ev.data && 'mockWidth' in Object(ev.data)) seen.mockWidth ??= ev.data.mockWidth;
    if (ev.data && ev.data.cw === 'frame-start') seen.frameStart ??= performance.now();
    if (ev.data && ev.data.cw === 'frame-ready') seen.content ??= performance.now();
  });
  const Real = window.WebSocket;
  if (!${sockets}) {
    window.WebSocket = class extends EventTarget {
      static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
      CONNECTING = 0; OPEN = 1; CLOSING = 2; CLOSED = 3;
      readyState = 0; bufferedAmount = 0; binaryType = 'blob';
      send() {} close() {}
    };
    return;
  }
  window.WebSocket = class extends Real {
    constructor(url, protocols) {
      super(url, protocols);
      const s = { asked: performance.now(), opened: null, synced: null };
      seen.sockets.push(s);
      this.addEventListener('open', () => { s.opened = performance.now(); });
      this.addEventListener('message', (ev) => {
        if (s.synced !== null || !(ev.data instanceof ArrayBuffer)) return;
        const b = new Uint8Array(ev.data);
        // y-protocols: message 0 is sync, and its step 2 carries the doc.
        if (b[0] === 0 && b[1] === 1) s.synced = performance.now();
      });
    }
  };
})();`;

const READ = `(() => {
  const nav = performance.getEntriesByType('navigation')[0];
  return {
    ...window.__cwFirst,
    pageWaitMs: nav.responseStart - nav.requestStart,
    pageEndMs: nav.responseEnd,
    windowWidth: innerWidth,
    resources: performance.getEntriesByType('resource')
      .filter((r) => r.initiatorType !== 'iframe')
      .map((r) => ({
        name: new URL(r.name).pathname + new URL(r.name).search,
        asked: r.startTime,
        start: r.requestStart || r.startTime,
        end: r.responseEnd,
      })),
  };
})()`;

interface Raw {
  content: number | null;
  frameAsked: number | null;
  frameStart?: number;
  mockWidth: number | null;
  windowWidth: number;
  sockets: Array<{ asked: number; opened: number | null; synced: number | null }>;
  pageWaitMs: number;
  pageEndMs: number;
  resources: PageLoad['trips'];
}

function loadOf(raw: Raw): PageLoad {
  const trips = [...raw.resources];
  for (const s of raw.sockets) {
    if (s.opened === null) continue;
    trips.push({ name: 'socket open', asked: s.asked, start: s.asked, end: s.opened });
    if (s.synced !== null) {
      trips.push({ name: 'socket sync', asked: s.opened, start: s.opened, end: s.synced });
    }
  }
  if (raw.frameAsked !== null && raw.frameStart !== undefined) {
    const { frameAsked: at, frameStart: end } = raw;
    trips.push({ name: 'frame', asked: at, start: at, end });
  }
  return {
    contentMs: raw.content,
    pageWaitMs: raw.pageWaitMs,
    pageEndMs: raw.pageEndMs,
    trips,
    frameAskedMs: raw.frameAsked,
    mockWidth: raw.mockWidth,
    windowWidth: raw.windowWidth,
  };
}

let browser: { proc: ChildProcess; profile: string } | undefined;

/** `loads` visits to `url`, one after another, in a browser of their own.
 *  `holdStyles` never answers the page's requests for its stylesheets. */
async function visit(
  url: string,
  row: string,
  loads: number,
  { sockets = true, holdStyles = false } = {},
): Promise<PageLoad[]> {
  const b = await launchChrome(
    resolveChromeBin(undefined),
    (profile) => chromeLaunchArgs({ width: 430, height: 932 }, profile),
    STARTUP_TIMEOUT_MS,
    `first-content-${process.pid}`,
    (started) => {
      browser = started;
    },
  );
  try {
    const cdp = await Cdp.connect(await pageSocketUrl(b.port, STARTUP_TIMEOUT_MS));
    // A reply that never comes would otherwise hold the whole run, unnamed.
    const call = (method: string, params: Record<string, unknown> = {}) =>
      withTimeout(cdp.send(method, params), CALL_MS, method);
    const read = (what: string, expression: string) =>
      withTimeout(cdp.evaluate(expression), CALL_MS, what);
    await call('Page.enable');
    await call('Runtime.enable');
    await call('Page.addScriptToEvaluateOnNewDocument', { source: PROBE(row, sockets) });
    if (holdStyles) await call('Fetch.enable', { patterns: [{ resourceType: 'Stylesheet' }] });
    const out: PageLoad[] = [];
    let last = 0;
    for (let i = 0; i < loads; i++) {
      await call('Page.navigate', { url });
      const end = Date.now() + CONTENT_DEADLINE_MS;
      while (Date.now() < end) {
        // The page before this one answers too, until this one has replaced it.
        const at = await read(
          'reading the content stamp',
          `performance.timeOrigin === ${last} ? null : (window.__cwFirst?.content ?? null)`,
        ).catch((e: unknown) => {
          step(String(e));
          return null;
        });
        if (at !== null) break;
        await sleep(50);
      }
      await sleep(SETTLE_MS);
      last = Number(await read('reading the time origin', 'performance.timeOrigin'));
      const load = loadOf((await read('reading the load', READ)) as Raw);
      step(`load ${i + 1} of ${loads}: content at ${load.contentMs?.toFixed(0) ?? 'never'}`);
      out.push(load);
    }
    cdp.close();
    return out;
  } finally {
    await stopBrowser(b.proc, b.profile);
    browser = undefined;
  }
}

async function main(part: 'loads' | 'held'): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'first-content-'));
  let handle: ServerHandle | undefined;
  let relay: Awaited<ReturnType<typeof startRelay>> | undefined;
  try {
    const widgetDist = join(dir, 'widget');
    await buildWidget(widgetDist);
    step('build the app bundles');
    const appDist = join(dir, 'app');
    const built = spawnSync(
      'bun',
      ['run', join(import.meta.dirname, '..', 'scripts', 'build.ts'), '--outdir', appDist],
      { encoding: 'utf8', timeout: 120_000 },
    );
    if (built.status !== 0) throw new Error(`app build failed:\n${built.stderr}`);
    const entry = parseAssetManifest(readFileSync(join(appDist, 'asset-manifest.json'), 'utf8'))[
      'board.js'
    ];
    if (!entry) throw new Error('the build names no board.js');
    const chunks = staticChunkClosure(entry, (name) => readFileSync(join(appDist, name), 'utf8'));

    handle = createServer({
      port: 0,
      dataDir: join(dir, 'data'),
      widgetDistDir: widgetDist,
      markdownAppDistDir: appDist,
      requireSignInToWrite: false,
    });
    const direct = `http://127.0.0.1:${handle.port}`;
    const post = async (path: string, payload: unknown) => {
      const res = await fetch(`${direct}${path}`, {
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
    let taskId = '';
    for (let i = 1; i <= 60; i++) {
      const made = (await post(`/workspaces/${ws}/tasks`, {
        title: `Check the Saltmarsh tide gauge, week ${i}`,
        body: 'Alice can read the tides so that sailors plan their crossing.',
        author,
      })) as { task: { id: string } };
      taskId = made.task.id;
    }
    const file = join(dir, 'ferry.html');
    writeFileSync(
      file,
      `<!doctype html><html><head><meta charset="utf-8"><title>Riverbend ferry</title>
<script>parent.postMessage({ mockWidth: innerWidth }, '*')</script></head>
<body><h1>Riverbend ferry</h1><p>Leaves on the hour.</p></body></html>`,
    );
    const mock = String(
      (await post(`/workspaces/${ws}/docs`, { docId: 'ferry', type: 'mockup', sourceUrl: file }))
        .docId,
    );
    await post(`/workspaces/${ws}/docs:attach`, { docId: mock });

    relay = await startRelay(handle.port, PHONE_5G);
    const far = `http://127.0.0.1:${relay.port}`;
    const row = `[data-task-id="${taskId}"]`;
    const boardPath = `/workspaces/${ws}`;
    const print = (run: FirstContentRun | HeldContentRun) =>
      process.stdout.write(`\n${JSON.stringify(run)}\n`);
    if (part === 'held') {
      step('a board whose socket never opens');
      const [boardWithoutSocket] = await visit(`${far}${boardPath}`, row, 1, { sockets: false });
      if (!boardWithoutSocket) throw new Error('no reading of the board without a socket');

      step('a mock whose host page is still waiting for its stylesheets');
      const mockBeforeStyles = await visit(`${far}${boardPath}/mockups/${mock}`, row, HELD_LOADS, {
        holdStyles: true,
      });
      print({ boardWithoutSocket, mockBeforeStyles });
      return;
    }
    const loads: FirstContentRun['loads'] = {
      'board cold': [],
      'board warm': [],
      'mock cold': [],
      'mock warm': [],
    };
    for (let i = 1; i <= RUNS; i++) {
      step(`run ${i} of ${RUNS}`);
      const [boardCold, boardWarm] = await visit(`${far}${boardPath}`, row, 2);
      const [mockCold, mockWarm] = await visit(`${far}${boardPath}/mockups/${mock}`, row, 2);
      if (boardCold) loads['board cold'].push(boardCold);
      if (boardWarm) loads['board warm'].push(boardWarm);
      if (mockCold) loads['mock cold'].push(mockCold);
      if (mockWarm) loads['mock warm'].push(mockWarm);
    }
    print({
      roundTripMs: PHONE_5G.roundTripMs,
      runs: RUNS,
      boardEntry: `/app/${entry}`,
      boardChunks: chunks.map((c) => `/app/${c}`),
      boardPath,
      loads,
    });
  } finally {
    if (browser) await stopBrowser(browser.proc, browser.profile);
    await relay?.close();
    await handle?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

setTimeout(() => {
  step('gave up after 220s');
  const b = browser;
  void (b ? stopBrowser(b.proc, b.profile) : Promise.resolve()).finally(() => process.exit(3));
}, 220_000).unref();
const part = process.argv[2];
if (part !== 'loads' && part !== 'held') throw new Error(`no such part: ${part}`);
await main(part);
process.exit(0);
