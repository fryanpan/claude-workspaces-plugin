/**
 * A slow Home's `[timing]` line says which part of the build took the time,
 * and no other page's line changes. On a clock only the test moves.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { homeBuildSuffix, timeHomeBuild } from '../src/home-build-timing.ts';
import { createServer } from '../src/server.ts';

let cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const undo of cleanups.reverse()) await undo();
  cleanups = [];
});

describe('homeBuildSuffix', () => {
  let now = 1000;
  beforeEach(() => {
    now = 1000;
    const clock = spyOn(performance, 'now').mockImplementation(() => now);
    cleanups.push(() => clock.mockRestore());
  });

  it('gives each part its own time, and what ran before the build', () => {
    const req = new Request('http://harborlight.test/');
    now = 1040;
    const partDone = timeHomeBuild(req);
    now = 1940;
    partDone('queue');
    now = 2000;
    partDone('messages');
    expect(homeBuildSuffix(req, 1000)).toBe(' before=40ms queue=900ms messages=60ms');
  });

  it('is empty for a request that built no Home', () => {
    expect(homeBuildSuffix(new Request('http://harborlight.test/x'), 1000)).toBe('');
  });
});

describe('the [timing] line', () => {
  it('names the parts for Home and for no other page', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'cw-home-timing-'));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const log = spyOn(console, 'error').mockImplementation(() => {});
    cleanups.push(() => log.mockRestore());
    const handle = createServer({ port: 0, dataDir, slowRequestMs: 0 });
    cleanups.push(() => handle.stop());
    const base = `http://127.0.0.1:${handle.port}`;
    const lineFor = (path: string) =>
      log.mock.calls.map((c) => String(c[0])).find((s) => s.startsWith(`[timing] GET ${path} `));

    const home = await fetch(`${base}/`);
    expect(home.status).toBe(200);
    expect(await home.text()).not.toContain('queue=');
    await (await fetch(`${base}/workspaces?format=json`)).text();

    expect(lineFor('/')).toMatch(
      / before=\d+ms queue=\d+ms messages=\d+ms boards=\d+ms html=\d+ms$/,
    );
    expect(lineFor('/workspaces')).toMatch(/bytes=\S+$/);
  });
});
