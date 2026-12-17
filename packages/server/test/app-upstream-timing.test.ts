/**
 * A slow proxied request's `[timing]` line names the wait on the app's own
 * server, so a reader can tell it from this server's share.
 *
 * Driven through a real server and a real upstream, on a clock only the test
 * moves: the upstream "takes" 5000 ms by advancing it.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appWaitSuffix, fetchFromApp, readAppBody } from '../src/app-upstream-timing.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { seedBoard } from './workspace-seed.ts';

const AGENT = { id: 'agent-harborlight', name: 'Harborlight site', kind: 'agent' };

let now = 1000;
let cleanups: (() => unknown)[] = [];

beforeEach(() => {
  now = 1000;
  const clock = spyOn(performance, 'now').mockImplementation(() => now);
  cleanups = [() => clock.mockRestore()];
});

afterEach(async () => {
  for (const undo of cleanups.reverse()) await undo();
});

/** An upstream that spends 5000 ms on every answer. */
function startUpstream(): { origin: string; stop: () => Promise<void> } {
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      now += 5000;
      const { pathname } = new URL(req.url);
      if (pathname === '/data.json') return Response.json({ rows: [1, 2, 3] });
      if (pathname === '/pixel.png') {
        return new Response(new Uint8Array(8), { headers: { 'content-type': 'image/png' } });
      }
      return new Response('<!doctype html><p>Harborlight</p>', {
        headers: { 'content-type': 'text/html' },
      });
    },
  });
  return { origin: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

describe('the [timing] line of a proxied app request', () => {
  let handle: ServerHandle;
  let base = '';
  let prefix = '';
  let upstream: ReturnType<typeof startUpstream>;
  let log: { mock: { calls: unknown[][] } };

  const lineFor = (path: string): string | undefined =>
    log.mock.calls.map((c) => String(c[0])).find((s) => s.startsWith(`[timing] GET ${path} `));

  beforeEach(async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'cw-app-timing-'));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
    upstream = startUpstream();
    cleanups.push(() => upstream.stop());
    const err = spyOn(console, 'error').mockImplementation(() => {});
    cleanups.push(() => err.mockRestore());
    log = err;
    handle = createServer({ port: 0, dataDir, slowRequestMs: 0 });
    cleanups.push(() => handle.stop());
    base = `http://127.0.0.1:${handle.port}`;
    const ws = await seedBoard(base);
    const attached = await fetch(`${base}/workspaces/${ws}/apps`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        docId: 'harborlight-site',
        origin: upstream.origin,
        title: 'Harborlight site',
        producedBy: { agentId: AGENT.id },
        author: AGENT,
      }),
    });
    expect(attached.status, await attached.clone().text()).toBe(200);
    prefix = ((await attached.json()) as { prefix: string }).prefix;
  });

  it('counts the headers and the body of a page, which the proxy buffers', async () => {
    const res = await fetch(`${base}${prefix}`);
    const page = await res.text();
    expect(res.status).toBe(200);
    expect(lineFor(prefix)).toMatch(
      / 5000ms status=200 bytes=\d+ app=5000ms \(headers and body\)$/,
    );
    // The reader is told none of it.
    expect(page).not.toContain('app=5000');
    expect(JSON.stringify([...res.headers])).not.toContain('app=');
  });

  it('counts the body of a file compression buffers, and prints no query', async () => {
    const res = await fetch(`${base}${prefix}data.json?user=Alice`);
    expect(await res.json()).toEqual({ rows: [1, 2, 3] });
    const line = lineFor(`${prefix}data.json`);
    expect(line).toMatch(/ app=5000ms \(headers and body\)$/);
    expect(line).not.toContain('Alice');
  });

  it('counts the headers alone when the body is streamed on', async () => {
    const res = await fetch(`${base}${prefix}pixel.png`);
    expect((await res.arrayBuffer()).byteLength).toBe(8);
    expect(lineFor(`${prefix}pixel.png`)).toMatch(/ app=5000ms \(headers\)$/);
  });

  it('says an app that is down gave no answer', async () => {
    await upstream.stop();
    const res = await fetch(`${base}${prefix}`);
    expect(res.status).toBe(503);
    expect(lineFor(prefix)).toMatch(/ status=503 bytes=\d+ app=0ms \(no answer\)$/);
  });

  it('leaves a route that is not proxied exactly as it was', async () => {
    const path = prefix.replace(/apps\/.*$/, 'docs');
    const res = await fetch(`${base}${path}`);
    expect(res.status).toBe(200);
    expect(lineFor(path)).toMatch(/ 0ms status=200 bytes=\d+$/);
  });
});

describe('the wait on the app', () => {
  it("adds the body's wait to the headers', and not the time between them", async () => {
    const upstream = startUpstream();
    cleanups.push(() => upstream.stop());
    const req = new Request('http://board.test/');
    const up = await fetchFromApp(req, new URL(upstream.origin), {});
    expect(appWaitSuffix(req)).toBe(' app=5000ms (headers)');
    now += 700;
    const page = await readAppBody(req, () => {
      now += 300;
      return up.text();
    });
    expect(page).toContain('Harborlight');
    // A second read is of bytes this server already holds.
    await readAppBody(req, async () => {
      now += 900;
    });
    expect(appWaitSuffix(req)).toBe(' app=5300ms (headers and body)');
  });

  it('is nothing for a request no app was asked about', async () => {
    const req = new Request('http://board.test/');
    expect(await readAppBody(req, async () => 'held')).toBe('held');
    expect(appWaitSuffix(req)).toBe('');
  });
});
