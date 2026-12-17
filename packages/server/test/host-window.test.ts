/**
 * Which board pages get a window of their own (`ownWindowHeaders` in
 * `src/frame-host.ts`), and which links out of a mock or an app open as an
 * ordinary tab. What a browser does with both is
 * `packages/widget/test/host-window-browser.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ownWindowHeaders } from '../src/frame-host.ts';
import { FRAME_HOST_SANDBOX } from '../src/mockup-frame.ts';
import { type ServerHandle, createServer } from '../src/server.ts';

let dir: string;
let handle: ServerHandle;
let base = '';
let ws = '';
/** The address of each page, by name. */
const at: Record<string, string> = {};
let dev: ReturnType<typeof Bun.serve>;

const BOARD = () => `127.0.0.1:${handle.port}`;
/** This machine, under a name that is not a board hostname. */
const OTHER = () => `localhost:${handle.port}`;
const get = (path: string, host: string) =>
  fetch(`${base}${path}`, { headers: { host }, redirect: 'manual' });
const post = async (path: string, body: unknown) => {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  expect(res.ok, `${path} ${res.status}`).toBe(true);
  return (await res.json()) as Record<string, unknown>;
};

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'host-window-'));
  // The frame origin names the port, so learn a free one first.
  const probe = createServer({ port: 0, dataDir: join(dir, 'probe') });
  const port = probe.port;
  await probe.stop();
  handle = createServer({
    port,
    dataDir: join(dir, 'data'),
    frameOrigin: `http://frames.localhost:${port}`,
    frameBoardHosts: ['127.0.0.1'],
    // Any folder: the small-screen view is served only with an app build.
    markdownAppDistDir: dir,
  });
  base = `http://127.0.0.1:${port}`;
  ws = (
    (await post('/workspaces', {
      name: 'Harborlight',
      author: { id: 'agent-cartographer', name: 'Cartographer', kind: 'agent' },
    })) as { workspace: { id: string } }
  ).workspace.id;
  const file = async (docId: string, type: string, name: string, text: string) => {
    const sourceUrl = join(dir, name);
    writeFileSync(sourceUrl, text);
    const id = String((await post(`/workspaces/${ws}/docs`, { docId, type, sourceUrl })).docId);
    await post(`/workspaces/${ws}/docs:attach`, { docId: id });
    return id;
  };
  const mock = await file('tides', 'mockup', 'tides.html', '<!doctype html><h1>Saltmarsh</h1>');
  const doc = await file('notes', 'markdown', 'notes.md', '# Saltmarsh\n');
  dev = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () =>
      new Response('<!doctype html><h1>Riverbend</h1>', {
        headers: { 'content-type': 'text/html' },
      }),
  });
  at.mock = `/workspaces/${ws}/mockups/${mock}`;
  at.small = `/workspaces/${ws}/docs/${doc}?mobile=iphone16`;
  at.app = String(
    (
      await post(`/workspaces/${ws}/apps`, {
        docId: 'riverbend',
        origin: `http://127.0.0.1:${dev.port}`,
      })
    ).prefix,
  );
});
afterAll(async () => {
  dev.stop(true);
  await handle.stop();
  rmSync(dir, { recursive: true, force: true });
});

const policyOf = async (path: string | undefined, host: string) => {
  const res = await get(path ?? '', host);
  await res.body?.cancel();
  return [res.status, res.headers.get('cross-origin-opener-policy')];
};

describe('a window of its own', () => {
  it('is for a page with a frame on the frame hostname', () => {
    expect(ownWindowHeaders({ origin: 'https://harborlight.frames.test', ticket: 't' })).toEqual({
      'cross-origin-opener-policy': 'same-origin',
    });
    expect(ownWindowHeaders(null)).toEqual({});
  });

  it.each(['mock', 'app', 'small'])('is given on a board hostname: %s', async (page) => {
    expect(await policyOf(at[page], BOARD())).toEqual([200, 'same-origin']);
  });

  it.each(['mock', 'app'])('is not given to a page with the opaque frame: %s', async (page) => {
    expect(await policyOf(at[page], OTHER())).toEqual([200, null]);
  });

  it('is never given to the sign-in popup, which answers the page that opened it', async () => {
    expect(await policyOf(`/widget-auth?workspace=${ws}`, BOARD())).toEqual([200, null]);
  });
});

describe('a link out of a mock or an app in a new tab', () => {
  const ESCAPE = 'allow-popups-to-escape-sandbox';
  const pageFlags = async (page: string, host: string) =>
    /sandbox="([^"]*)"/.exec(await (await get(at[page] ?? '', host)).text())?.[1]?.split(' ');

  it.each(['mock', 'app'])('is an ordinary tab from the frame hostname: %s', async (page) => {
    expect(await pageFlags(page, BOARD())).toContain(ESCAPE);
    expect(FRAME_HOST_SANDBOX.split(' ')).toContain(ESCAPE);
  });

  it.each(['mock', 'app'])('stays in the sandbox from the opaque frame: %s', async (page) => {
    expect(await pageFlags(page, OTHER())).not.toContain(ESCAPE);
    const frame = await get(`${at[page]}?cw-frame=1`, OTHER());
    const policy = frame.headers.get('content-security-policy')?.split(/[ ;]+/);
    expect(policy).toContain('allow-popups');
    expect(policy).not.toContain(ESCAPE);
  });
});
