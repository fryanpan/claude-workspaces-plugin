/**
 * An attached app's shared state through the REAL server.
 *
 * A served app frame carries a seed naming its viewer; two viewers' sockets
 * share one state, and a write by either reaches both. A read-only token
 * writes nothing. A connected agent whose member has edit access changes the
 * state with `set_component_state`'s route and every open socket gets it;
 * one whose member only reads or comments is refused and changes nothing.
 * Then the upgrade's own refusals.
 *
 * Real server, port 0, a temp data dir, house names.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  APP_STATE_COMPONENT,
  APP_STATE_SEED_ATTR,
  type AppStateSeed,
  parseAppStateSeed,
} from '@claude-workspaces/core/app-state';
import { type ServerHandle, createServer } from '../src/server.ts';
import { signedInPerson } from './signed-in-person.ts';
import { waitFor } from './wait-for.ts';

setDefaultTimeout(30_000);

const AGENT = { id: 'agent-harborlight', name: 'Harborlight Agent', kind: 'agent' };
const json = { 'content-type': 'application/json' };
const UPGRADE = {
  upgrade: 'websocket',
  connection: 'upgrade',
  'sec-websocket-version': '13',
  'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
};

interface Frame {
  type: string;
  [k: string]: unknown;
}

/** The app's dev server: one map page that loads the client. */
function startApp() {
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () =>
      new Response(
        '<!doctype html><html><head><title>Riverbend map</title>' +
          '<script src="/widget/app-state.js"></script></head><body><h1>Riverbend</h1></body></html>',
        { headers: { 'content-type': 'text/html; charset=utf-8' } },
      ),
  });
  return { origin: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

let handle: ServerHandle;
let dataDir = '';
let base = '';
let wsBase = '';
let app: ReturnType<typeof startApp>;
let board = '';
let docId = '';
let otherDoc = '';
const keys: Record<'view' | 'comment' | 'edit', string> = { view: '', comment: '', edit: '' };

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: { ...json, ...headers },
    body: JSON.stringify(body),
  });

/** A member at `access`, connected: their agent's key. */
async function connectedAgent(email: string, name: string, access: 'view' | 'comment' | 'edit') {
  const link = handle.shareLinks.create({ workspaceId: board, createdBy: 'known-owner' });
  handle.shareLinks.addToAudience(board, [email], 'Saltmarsh');
  expect(handle.shareLinks.redeem(link.linkId, email)).toMatchObject({ ok: true });
  if (access !== 'edit') {
    expect(handle.shareLinks.setMemberRole(board, email, 'member', access)).toBe(true);
  }
  const person = signedInPerson(handle, dataDir, base, { email, name });
  const made = await fetch(`${base}/workspaces/${board}/me/agent-connect`, {
    method: 'POST',
    headers: { ...json, ...person.headers },
  });
  expect(made.status).toBe(201);
  const res = await fetch(((await made.json()) as { url: string }).url, { method: 'POST' });
  expect(res.status).toBe(201);
  return ((await res.json()) as { token: string }).token;
}

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'cw-app-state-'));
  app = startApp();
  // The loopback owner's own machine: a page that proved nobody is the owner
  // (`requireSignInToWrite: false`, as the browser drivers run).
  handle = createServer({ port: 0, dataDir, requireSignInToWrite: false } as Parameters<
    typeof createServer
  >[0]);
  base = `http://127.0.0.1:${handle.port}`;
  wsBase = `ws://127.0.0.1:${handle.port}`;
  const ws = await post('/workspaces', { name: 'Harborlight', author: AGENT });
  board = ((await ws.json()) as { workspace: { id: string } }).workspace.id;
  for (const name of ['riverbend-map', 'saltmarsh-map']) {
    const r = await post(`/workspaces/${board}/apps`, { docId: name, origin: app.origin });
    expect(r.status, await r.clone().text()).toBe(200);
    const id = ((await r.json()) as { docId: string }).docId;
    if (name === 'riverbend-map') docId = id;
    else otherDoc = id;
  }
  for (const [access, email, name] of [
    ['view', 'bob.reader@harborlight.example', 'Bob'],
    ['comment', 'saltmarsh.commenter@harborlight.example', 'Saltmarsh'],
    ['edit', 'riverbend@harborlight.example', 'Riverbend'],
  ] as const) {
    keys[access] = await connectedAgent(email, name, access);
  }
});

afterAll(async () => {
  await handle.stop();
  app.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

/** The seed the server wrote into the app's frame. */
async function frameSeed(id = docId): Promise<AppStateSeed> {
  const r = await fetch(`${base}/workspaces/${board}/apps/${id}/?cw-frame=1`);
  expect(r.status).toBe(200);
  const m = new RegExp(
    `<script type="application/json" ${APP_STATE_SEED_ATTR}>([^<]*)</script>`,
  ).exec(await r.text());
  const seed = parseAppStateSeed(m?.[1]);
  if (!seed) throw new Error('no app state seed in the frame');
  return seed;
}

async function open(seed: { socket: string; token: string }, origin = 'null') {
  const url = `${wsBase}${seed.socket}?token=${encodeURIComponent(seed.token)}`;
  const ws = new WebSocket(url, { headers: { origin } } as unknown as string[]);
  const frames: Frame[] = [];
  ws.addEventListener('message', (ev) => {
    if (typeof ev.data === 'string') frames.push(JSON.parse(ev.data) as Frame);
  });
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve());
    ws.addEventListener('error', () => reject(new Error('app state socket refused')));
  });
  await waitFor(() => frames.some((f) => f.type === 'ready'), { describe: 'ready' });
  return { ws, frames };
}

/** The newest whole state a socket was sent. */
const latest = (frames: Frame[]) =>
  [...frames].reverse().find((f) => f.type === 'state' || f.type === 'ready')?.state as
    | Record<string, unknown>
    | undefined;

/** `set_component_state`'s and `get_component_state`'s route for the app's state. */
const stateUrl = () =>
  `/workspaces/${board}/docs/${docId}/agent-components/${APP_STATE_COMPONENT}/state`;

describe('the app state socket', () => {
  it("writes the socket's path and an editing viewer into the owner's frame", async () => {
    const seed = await frameSeed();
    expect(seed.socket).toBe(`/workspaces/${board}/docs/${docId}/app-state`);
    expect(seed.viewer.role).toBe('edit');
    expect(seed.viewer.canWrite).toBe(true);
    const host = await fetch(`${base}/workspaces/${board}/apps/${docId}/`).then((r) => r.text());
    expect(host).not.toContain(APP_STATE_SEED_ATTR);
  });

  it("a write by one viewer reaches the other viewer's socket", async () => {
    const a = await open(await frameSeed());
    const b = await open(await frameSeed());
    expect(a.frames[0]).toMatchObject({ type: 'ready', canWrite: true });
    a.ws.send(JSON.stringify({ type: 'set', path: 'pins.ferry', value: { at: [1, 2] }, id: 'w1' }));
    await waitFor(() => a.frames.some((f) => f.type === 'ok' && f.id === 'w1'), {
      describe: 'the write acknowledged',
    });
    await waitFor(() => latest(b.frames)?.pins !== undefined, { describe: 'b sees the pin' });
    expect(latest(b.frames)).toEqual({ pins: { ferry: { at: [1, 2] } } });
    b.ws.send(JSON.stringify({ type: 'push', path: 'notes', value: 'Saltmarsh first' }));
    await waitFor(() => Array.isArray(latest(a.frames)?.notes), { describe: 'a sees the note' });
    expect(latest(a.frames)?.notes).toEqual(['Saltmarsh first']);
    a.ws.close();
    b.ws.close();
  });

  it('a read-only viewer sees the state and every write of theirs is refused', async () => {
    const minted = handle.appState.mint(board, docId, 'guest-riverbend', 'view');
    const reader = await open({
      socket: `/workspaces/${board}/docs/${docId}/app-state`,
      ...minted,
    });
    expect(reader.frames[0]).toMatchObject({ type: 'ready', canWrite: false });
    expect(latest(reader.frames)?.pins).toEqual({ ferry: { at: [1, 2] } });
    reader.ws.send(JSON.stringify({ type: 'set', path: 'pins.ferry', value: null, id: 'r1' }));
    await waitFor(() => reader.frames.some((f) => f.type === 'error'), { describe: 'refused' });
    expect(reader.frames.find((f) => f.type === 'error')).toMatchObject({
      code: 'read_only',
      id: 'r1',
    });
    const read = await fetch(`${base}${stateUrl()}`).then((r) => r.json());
    expect((read as { value: { pins: unknown } }).value.pins).toEqual({ ferry: { at: [1, 2] } });
    reader.ws.close();
  });
});

describe("an agent and the app's shared state", () => {
  const asAgent = (token: string, ops: unknown) =>
    post(
      stateUrl(),
      { ops, author: { id: 'agent-x', name: 'Agent' } },
      {
        authorization: `Bearer ${token}`,
      },
    );

  it('an agent whose member edits changes the state live, and every open copy gets it', async () => {
    const viewer = await open(await frameSeed());
    const res = await asAgent(keys.edit, [
      { op: 'set', path: 'layers.tides', value: { url: '/tides.json' } },
    ]);
    expect(res.status, await res.clone().text()).toBe(200);
    await waitFor(() => latest(viewer.frames)?.layers !== undefined, {
      describe: 'the open copy redrew',
    });
    expect(latest(viewer.frames)?.layers).toEqual({ tides: { url: '/tides.json' } });
    viewer.ws.close();
  });

  for (const access of ['view', 'comment'] as const) {
    it(`an agent whose member can only ${access} is refused and changes nothing`, async () => {
      const res = await asAgent(keys[access], [{ op: 'delete', path: 'layers' }]);
      expect(res.status).toBe(403);
      const read = (await fetch(`${base}${stateUrl()}`).then((r) => r.json())) as {
        value: Record<string, unknown>;
      };
      expect(read.value.layers).toEqual({ tides: { url: '/tides.json' } });
    });
  }
});

describe('the upgrade refuses', () => {
  const status = (path: string, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, { headers: { ...UPGRADE, ...headers } }).then((r) => r.status);

  it('no token, another doc’s token, and a page on another site', async () => {
    const seed = await frameSeed();
    expect(await status(seed.socket, { origin: 'null' })).toBe(401);
    const other = await frameSeed(otherDoc);
    expect(
      await status(`${seed.socket}?token=${encodeURIComponent(other.token)}`, { origin: 'null' }),
    ).toBe(401);
    expect(
      await status(`${seed.socket}?token=${encodeURIComponent(seed.token)}`, {
        origin: 'https://elsewhere.example',
      }),
    ).toBe(403);
  });

  it('opens on the address the host page relays a sandboxed frame to', async () => {
    const seed = await frameSeed();
    const relayed = `${seed.socket}?token=${encodeURIComponent(seed.token)}&cw-via=mock-frame`;
    expect(await status(relayed, { origin: base })).toBe(101);
  });
});
