#!/usr/bin/env bun
/**
 * Runs the plugin's shipped mock render check against a real board server.
 *
 * Four mocks, each served the way a reader gets it — host page, sandboxed
 * frame, widget injected into the frame:
 *   - one that fits a phone,
 *   - one with a 1000px-wide table, which scrolls sideways at 430,
 *   - one linking a hashed `/app/` stylesheet and script a deploy has renamed,
 *     so both answer 404, plus a stylesheet on another origin that also
 *     answers 404 and must not count, and an iframe of its own carrying the
 *     host page's `data-cw-mock-frame` marker, as copied board markup can; checked on
 *     the board, and again from a plain static server with no host page,
 *   - the fitting one again, from a server that has no widget build, so the
 *     widget never appears.
 * The check is spawned as a separate process, with `node` as the skill tells
 * an agent in another repository to run it (or bun where node predates 22).
 *
 * Spawned by `check-mock-render.test.ts`, which reads the JSON it prints.
 *
 * audit: no-text — nothing here reads a source file, a bundle or a
 * stylesheet; every value it returns came from the check's own output.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveChromeBin } from '../../../scripts/ui-shot-lib.ts';
import { type ServerHandle, createServer } from '../../server/src/server.ts';

export interface CheckRun {
  status: number | null;
  /** The last line the check printed, parsed. */
  verdict: {
    pass: boolean;
    /** `documents`: what the check read at that size, the host page and the mock's frame. */
    results: Array<{
      size: string;
      pass: boolean;
      failures: string[];
      documents: unknown[];
      /** Every stylesheet and script response; `fromMock` is false for the host page's own. */
      linked: Array<{ url: string; status: number; fromMock: boolean }>;
    }>;
  } | null;
  stderr: string;
}

export interface RenderReading {
  fits: CheckRun;
  wide: CheckRun;
  noWidget: CheckRun;
  deadLinks: CheckRun;
  /** The same mock from a plain static server: no host page, no widget. */
  deadLinksAlone: CheckRun;
  /** The origin of the board that served `deadLinks`, of the static server, and of the other board. */
  boardOrigin: string;
  staticOrigin: string;
  otherOrigin: string;
}

const CHECK = join(import.meta.dirname, '../skills/building-a-mock/check-mock-render.mjs');

/** `node` as the skill tells an agent to run it, when this machine's node
 *  has a WebSocket (22+); otherwise this bun, which runs the same script. */
const RUNTIME =
  spawnSync('node', ['-e', "process.exit(typeof WebSocket === 'function' ? 0 : 1)"]).status === 0
    ? 'node'
    : process.execPath;

const page = (body: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Harborlight berths</title></head><body style="margin:0;font:16px sans-serif">${body}</body></html>`;

const FITS = page('<h1>Harborlight berths</h1><p>Riverbend: 3 free. Saltmarsh: full.</p>');
const WIDE = page(
  '<h1>Harborlight berths</h1><table style="width:1000px"><tr><td>Riverbend</td><td>Saltmarsh</td></tr></table>',
);

/** A captured surface whose hashed files a later deploy renamed. */
const deadLinks = (otherOrigin: string) =>
  page(
    `<link rel="stylesheet" href="/app/board-0123abcd.css"><script src="/app/board-0123abcd.js"></script><link rel="stylesheet" href="${otherOrigin}/app/vendor-0123abcd.css"><iframe data-cw-mock-frame srcdoc="<p>Saltmarsh</p>" style="width:200px;height:60px;border:0"></iframe><h1>Harborlight berths</h1><p>Riverbend: 3 free.</p>`,
  );

async function buildWidget(dist: string): Promise<void> {
  const src = (f: string) => join(import.meta.dirname, '../../widget/src', f);
  const built = await Bun.build({
    entrypoints: [
      src('widget-iife.ts'),
      src('mockup-live.ts'),
      src('mock-bridge.ts'),
      src('mock-host.ts'),
    ],
    outdir: dist,
    target: 'browser',
    format: 'iife',
    naming: '[name].js',
  });
  if (!built.success) throw new Error(`widget build failed: ${built.logs.join('\n')}`);
  renameSync(join(dist, 'widget-iife.js'), join(dist, 'widget.iife.js'));
}

/** A board server holding one mock per page given; answers each mock's URL. */
async function serve(
  dir: string,
  name: string,
  widgetDistDir: string | undefined,
  mocks: Record<string, string>,
): Promise<{ handle: ServerHandle; urls: Record<string, string> }> {
  const handle = createServer({
    port: 0,
    dataDir: join(dir, `data-${name}`),
    widgetDistDir,
    requireSignInToWrite: false,
  });
  const base = `http://127.0.0.1:${handle.port}`;
  const post = async (path: string, body: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
    return (await res.json()) as Record<string, unknown>;
  };
  const agent = { id: 'agent-cartographer', name: 'Cartographer', kind: 'agent' };
  const ws = (
    (await post('/workspaces', { name: 'Harborlight', author: agent })) as {
      workspace: { id: string };
    }
  ).workspace.id;
  const urls: Record<string, string> = {};
  for (const [key, html] of Object.entries(mocks)) {
    const file = join(dir, `${name}-${key}.html`);
    writeFileSync(file, html);
    const docId = String(
      (await post(`/workspaces/${ws}/docs`, { docId: key, type: 'mockup', sourceUrl: file })).docId,
    );
    await post(`/workspaces/${ws}/docs:attach`, { docId });
    urls[key] = `${base}/workspaces/${ws}/mockups/${docId}`;
  }
  return { handle, urls };
}

/** How long the check waits for the widget at each size, where it can appear. */
const WIDGET_WAIT_MS = 15_000;
/**
 * The same wait on the server with no widget build. The check waits out its
 * whole timeout at every size when the widget never comes, so at 15s this one
 * run was 45s of a 58-71s file on CI. Nothing can appear here however long
 * it waits: the server has no widget to serve. What the case proves is that
 * the check reports the absence once its wait ends, which a short wait shows
 * as well as a long one; `fits` is the control that a widget which is there
 * is found.
 */
const ABSENT_WIDGET_WAIT_MS = 3_000;

/** Async, so the servers in this process keep answering while the check runs. */
function runCheck(url: string, out: string, timeoutMs = WIDGET_WAIT_MS): Promise<CheckRun> {
  const args = [CHECK, '--url', url, '--out', out, '--chrome', resolveChromeBin(undefined)];
  const child = spawn(RUNTIME, [...args, '--timeout', String(timeoutMs)], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => {
    stdout += String(d);
  });
  child.stderr.on('data', (d) => {
    stderr += String(d);
  });
  return new Promise((resolve) => {
    child.on('close', (status) => {
      const last = stdout.trim().split('\n').at(-1) ?? '';
      let verdict: CheckRun['verdict'] = null;
      try {
        verdict = JSON.parse(last) as CheckRun['verdict'];
      } catch {
        verdict = null;
      }
      resolve({ status, verdict, stderr });
    });
  });
}

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'mock-render-check-'));
  const handles: ServerHandle[] = [];
  const stops: Array<() => unknown> = [];
  try {
    const dist = join(dir, 'widget');
    await buildWidget(dist);
    const bare = await serve(dir, 'bare', undefined, { fits: FITS });
    handles.push(bare.handle);
    const otherOrigin = new URL(bare.urls.fits ?? '').origin;
    const withWidget = await serve(dir, 'board', dist, {
      fits: FITS,
      wide: WIDE,
      deadLinks: deadLinks(otherOrigin),
    });
    handles.push(withWidget.handle);
    // A board's frame address opened at top level answers the host page, so
    // a mock with no host page needs a server that is not a board.
    const html = deadLinks(otherOrigin);
    const plain = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (req) =>
        new URL(req.url).pathname === '/mock.html'
          ? new Response(html, { headers: { 'content-type': 'text/html' } })
          : new Response('not found', { status: 404 }),
    });
    stops.push(() => plain.stop(true));
    const staticOrigin = `http://127.0.0.1:${plain.port}`;
    // Beside the others, not after them: these two spend most of their time
    // waiting for a widget that never comes.
    const absent = (async () => ({
      noWidget: await runCheck(bare.urls.fits ?? '', join(dir, 'bare'), ABSENT_WIDGET_WAIT_MS),
      deadLinksAlone: await runCheck(
        `${staticOrigin}/mock.html`,
        join(dir, 'dead-alone'),
        ABSENT_WIDGET_WAIT_MS,
      ),
    }))();
    const present = {
      fits: await runCheck(withWidget.urls.fits ?? '', join(dir, 'fits')),
      wide: await runCheck(withWidget.urls.wide ?? '', join(dir, 'wide')),
      deadLinks: await runCheck(withWidget.urls.deadLinks ?? '', join(dir, 'dead')),
    };
    const reading: RenderReading = {
      boardOrigin: new URL(withWidget.urls.fits ?? '').origin,
      otherOrigin,
      staticOrigin,
      ...present,
      ...(await absent),
    };
    process.stdout.write(`\n${JSON.stringify(reading)}\n`);
  } finally {
    for (const stop of stops) await stop();
    for (const h of handles) await h.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

await main();
process.exit(0);
