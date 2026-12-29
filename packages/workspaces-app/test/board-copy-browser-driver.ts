#!/usr/bin/env bun
/**
 * A board whose doc is about 180 KB compressed, opened in headless Chromium
 * against a real server through `throttle-relay.ts`, with the page's early
 * copy of that doc sent as it is, refused, or never answered.
 *
 * `BOARD_COPY_LINKS=<mbps>:<rtt>,...` names the links and `BOARD_COPY_LOADS`
 * the warm loads on each; every link and arm is one browser, whose first load
 * is the cold one. `BOARD_COPY_ARMS` is a comma list of the arms.
 *
 * A link's arms run side by side, since most of a load is spent waiting on the
 * link. Each browser says its arm in its user agent, which the server keeps on
 * every load report, so an arm reads only its own.
 *
 * The relay paces each connection by itself, so a socket beside the copy
 * costs the copy no bandwidth here, as it would on a real link.
 *
 * Spawned by `board-copy-browser.test.ts`, which reads the JSON it prints.
 */
import { type ChildProcess, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
import type { BoardCopyGroup, BoardCopyLoad, BoardCopyRun, CopyArm } from './board-copy-reading.ts';
import { startRelay } from './throttle-relay.ts';

const LINKS = (process.env.BOARD_COPY_LINKS ?? '2:150').split(',').map((link) => {
  const [mbps, rtt] = link.split(':').map(Number);
  if (!mbps || !rtt) throw new Error(`not a link: ${link}`);
  return { mbps, rtt };
});
const WARM_LOADS = Number(process.env.BOARD_COPY_LOADS ?? 2);
const ARMS = (process.env.BOARD_COPY_ARMS ?? 'copy sent,copy refused,copy stalled').split(
  ',',
) as CopyArm[];
/** The compressed size of the board doc the slow loads were measured on. */
const DOC_GZIP_BYTES = 180_000;
const CONTENT_DEADLINE_MS = 20_000;
const CALL_MS = 15_000;
/** How long a load's report may take to reach the server. */
const REPORT_DEADLINE_MS = 10_000;
/** Lets a load's last requests finish before the next one. */
const SETTLE_MS = 1_000;
const GIVE_UP_MS = Number(process.env.BOARD_COPY_GIVE_UP_MS ?? 220_000);

const step = (what: string): void => {
  process.stderr.write(`[board-copy-driver] ${what}\n`);
};

/** Installed before the page's own scripts. */
const PROBE = (row: string): string => `(() => {
  if (window.top !== window) return;
  try { localStorage.setItem('feedback-user-name', 'Alice'); } catch {}
  // No copy kept on the device, so a warm load too draws from the early copy.
  Object.defineProperty(window, 'indexedDB', { value: undefined });
  const seen = window.__cwCopy = { tasks: null, open: null, sync: null, bytes: null };
  new MutationObserver(() => {
    if (seen.tasks === null && document.querySelector(${JSON.stringify(row)})) {
      seen.tasks = performance.now();
    }
  }).observe(document, { subtree: true, childList: true, attributes: true });
  const Real = window.WebSocket;
  let board = false;
  window.WebSocket = class extends Real {
    constructor(url, protocols) {
      super(url, protocols);
      if (board || !/\\/workspaces\\/[^/]+\\/y$/.test(new URL(url, location.href).pathname)) return;
      board = true;
      this.addEventListener('open', () => { seen.open = performance.now(); });
      this.addEventListener('message', (ev) => {
        if (seen.sync !== null || !(ev.data instanceof ArrayBuffer)) return;
        const b = new Uint8Array(ev.data);
        // y-protocols: message 0 is sync, and its step 2 carries the doc.
        if (b[0] === 0 && b[1] === 1) { seen.sync = performance.now(); seen.bytes = b.length; }
      });
    }
  };
})();`;

const READ = `(() => {
  const copy = performance.getEntriesByType('resource').find((r) => r.name.includes('/y?snapshot=1'));
  return { ...window.__cwCopy, copyEnd: copy && copy.encodedBodySize > 0 ? copy.responseEnd : null };
})()`;

interface Raw {
  tasks: number | null;
  open: number | null;
  sync: number | null;
  bytes: number | null;
  copyEnd: number | null;
}

type Report = NonNullable<BoardCopyLoad['report']> & { ts: number; ua?: string };

const browsers = new Set<{ proc: ChildProcess; profile: string }>();

const stopAll = (): Promise<unknown> =>
  Promise.all([...browsers].map((b) => stopBrowser(b.proc, b.profile)));

/** What an arm's browser adds to its user agent. */
const armTag = (arm: CopyArm): string => `cw-${arm.replace(' ', '-')}`;

/** A cold load of `url` and `WARM_LOADS` more, in a browser of their own. */
async function visit(
  url: string,
  row: string,
  arm: CopyArm,
  latestReportOf: (arm: CopyArm) => Promise<Report | null>,
): Promise<BoardCopyLoad[]> {
  const latestReport = () => latestReportOf(arm);
  let mine: { proc: ChildProcess; profile: string } | undefined;
  const b = await launchChrome(
    resolveChromeBin(undefined),
    (profile) => chromeLaunchArgs({ width: 430, height: 932 }, profile),
    STARTUP_TIMEOUT_MS,
    `board-copy-${process.pid}-${armTag(arm)}`,
    (started) => {
      mine = started;
      browsers.add(started);
    },
  );
  try {
    const cdp = await Cdp.connect(await pageSocketUrl(b.port, STARTUP_TIMEOUT_MS));
    const call = (method: string, params: Record<string, unknown> = {}) =>
      withTimeout(cdp.send(method, params), CALL_MS, method);
    const read = (what: string, expression: string) =>
      withTimeout(cdp.evaluate(expression), CALL_MS, what);
    await call('Page.enable');
    await call('Runtime.enable');
    await call('Page.addScriptToEvaluateOnNewDocument', { source: PROBE(row) });
    const { userAgent } = (await call('Browser.getVersion')) as { userAgent: string };
    await call('Network.setUserAgentOverride', { userAgent: `${userAgent} ${armTag(arm)}` });
    if (arm === 'copy refused') {
      await call('Network.enable');
      await call('Network.setBlockedURLs', { urls: ['*/y?snapshot=1'] });
    }
    // Paused and never answered: a read that makes no progress at all.
    if (arm === 'copy stalled') {
      await call('Fetch.enable', { patterns: [{ urlPattern: '*/y\\?snapshot=1' }] });
    }
    const out: BoardCopyLoad[] = [];
    let last = 0;
    for (let i = 0; i <= WARM_LOADS; i++) {
      const before = (await latestReport())?.ts ?? 0;
      await call('Page.navigate', { url });
      const end = Date.now() + CONTENT_DEADLINE_MS;
      while (Date.now() < end) {
        const at = await read(
          'reading the tasks stamp',
          `performance.timeOrigin === ${last} ? null : (window.__cwCopy?.tasks ?? null)`,
        ).catch((e: unknown) => {
          step(String(e));
          return null;
        });
        if (at !== null) break;
        await sleep(50);
      }
      await sleep(SETTLE_MS);
      last = Number(await read('reading the time origin', 'performance.timeOrigin'));
      const raw = (await read('reading the load', READ)) as Raw;
      let report = await latestReport();
      const reportBy = Date.now() + REPORT_DEADLINE_MS;
      while ((report?.ts ?? 0) <= before && Date.now() < reportBy) {
        await sleep(50);
        report = await latestReport();
      }
      out.push({
        tasksMs: raw.tasks,
        socketOpenMs: raw.open,
        socketSyncMs: raw.sync,
        socketSyncBytes: raw.bytes,
        copyEndMs: raw.copyEnd,
        report: report && report.ts > before ? report : null,
      });
      step(`${arm}, load ${i + 1}: tasks at ${raw.tasks?.toFixed(0) ?? 'never'}`);
    }
    cdp.close();
    return out;
  } finally {
    await stopBrowser(b.proc, b.profile);
    if (mine) browsers.delete(mine);
  }
}

/** Words from a fixed generator, so the doc compresses about as prose does. */
function prose(seed: number): (words: number) => string {
  let state = seed;
  const next = (n: number): number => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((state / 0x1_0000_0000) * n);
  };
  const syllables = 'ba den fir gol har in ka lum mor ne pil ras sal tid ver wen'.split(' ');
  const word = () => Array.from({ length: 2 + next(2) }, () => syllables[next(16)]).join('');
  const vocabulary = Array.from({ length: 1_500 }, word);
  return (words) => Array.from({ length: words }, () => vocabulary[next(1_500)]).join(' ');
}

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'board-copy-'));
  let handle: ServerHandle | undefined;
  try {
    const widgetDist = join(dir, 'widget');
    await buildWidget(widgetDist);
    const appDist = join(dir, 'app');
    const built = spawnSync(
      'bun',
      ['run', join(import.meta.dirname, '..', 'scripts', 'build.ts'), '--outdir', appDist],
      { encoding: 'utf8', timeout: 120_000 },
    );
    if (built.status !== 0) throw new Error(`app build failed:\n${built.stderr}`);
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

    const words = prose(7);
    let taskId = '';
    let docBytes = 0;
    let docGzipBytes = 0;
    for (let made = 0; docGzipBytes < DOC_GZIP_BYTES; made += 50) {
      if (made > 3_000) throw new Error(`the doc stayed at ${docGzipBytes} bytes`);
      for (let i = 0; i < 50; i++) {
        const { task } = (await post(`/workspaces/${ws}/tasks`, {
          title: `Saltmarsh gauge ${made + i}: ${words(120)}`,
          body: 'Alice can read the tides so that sailors plan their crossing.',
          author,
        })) as { task: { id: string } };
        taskId = task.id;
      }
      const copy = new Uint8Array(
        await (await fetch(`${direct}/workspaces/${ws}/y?snapshot=1`)).arrayBuffer(),
      );
      docBytes = copy.length;
      docGzipBytes = Bun.gzipSync(copy).length;
    }
    step(`the board doc is ${docBytes} bytes, ${docGzipBytes} compressed`);

    const latestReportOf = async (arm: CopyArm): Promise<Report | null> => {
      const res = await fetch(`${direct}/workspaces/${ws}/load-reports`);
      const { reports } = (await res.json()) as { reports: Report[] };
      return reports.find((r) => r.ua?.includes(armTag(arm))) ?? null;
    };
    const groups: BoardCopyGroup[] = [];
    for (const { mbps, rtt } of LINKS) {
      const relay = await startRelay(handle.port, {
        downBitsPerSecond: mbps * 1_000_000,
        upBitsPerSecond: mbps * 500_000,
        roundTripMs: rtt,
      });
      const visits = await Promise.all(
        ARMS.map(async (arm) => {
          step(`${mbps} Mbps, ${rtt} ms, ${arm}`);
          const loads = await visit(
            `http://127.0.0.1:${relay.port}/workspaces/${ws}`,
            `[data-task-id="${taskId}"]`,
            arm,
            latestReportOf,
          );
          return { arm, loads };
        }),
      );
      for (const { arm, loads } of visits) {
        const at = { mbps, roundTripMs: rtt, arm };
        groups.push({ ...at, cache: 'cold', loads: loads.slice(0, 1) });
        groups.push({ ...at, cache: 'warm', loads: loads.slice(1) });
      }
      await relay.close();
    }
    const run: BoardCopyRun = { docBytes, docGzipBytes, groups };
    process.stdout.write(`\n${JSON.stringify(run)}\n`);
  } finally {
    await stopAll();
    await handle?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

setTimeout(() => {
  step(`gave up after ${GIVE_UP_MS} ms`);
  void stopAll().finally(() => process.exit(3));
}, GIVE_UP_MS).unref();
await main();
process.exit(0);
