/**
 * An app's frame on the frame hostname, on a server where browsers must sign
 * in: a signed-in editor's frame gets an editing app state token and writes
 * through the socket its host page relays; a host page served to nobody gets
 * a read-only one.
 *
 * The frame's own document request carries the frame cookie, not the board's
 * session, so it proves nobody. What the host page knew about its reader
 * travels in the frame ticket (`frame-ticket.ts`), as app voice's verdict
 * does. Driven as a browser drives it: the host page, the ticket's redeem,
 * the frame with the cookie, then the socket on the board's hostname.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  APP_STATE_SEED_ATTR,
  type AppStateSeed,
  parseAppStateSeed,
} from '@claude-workspaces/core/app-state';
import { resetOwnerIdentities } from '../src/actor-identity.ts';
import { frameKeys, mintFrameTicket } from '../src/frame-ticket.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { loadCookieKey } from '../src/share/link-session.ts';
import { signedInPerson } from './signed-in-person.ts';
import { waitFor } from './wait-for.ts';

const OWNER_EMAIL = 'owner@harborlight.test';

describe("an app's shared state through the frame hostname", () => {
  let handle: ServerHandle;
  let page: ReturnType<typeof Bun.serve>;
  let dataDir: string;
  let base = '';
  let ws = '';
  let doc = '';
  let riverbend: { id: string; headers: Record<string, string> };
  const BOARD = () => ({ host: `127.0.0.1:${handle.port}` });
  const FRAMES = () => ({ host: `frames.localhost:${handle.port}` });

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'app-state-frame-host-'));
    page = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () =>
        new Response(
          '<!doctype html><html><head><script src="/widget/app-state.js"></script></head>' +
            '<body><h1>Riverbend map</h1></body></html>',
          { headers: { 'content-type': 'text/html' } },
        ),
    });
    // The frame origin names the port, so a probe learns a free one first.
    const probe = createServer({ port: 0, dataDir });
    const port = probe.port;
    await probe.stop();
    handle = createServer({
      port,
      dataDir,
      frameOrigin: `http://frames.localhost:${port}`,
      frameBoardHosts: ['127.0.0.1'],
      requireSignInToWrite: true,
      ownerEmail: OWNER_EMAIL,
    });
    base = `http://127.0.0.1:${handle.port}`;
    const made = await fetch(`${base}/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...BOARD() },
      body: JSON.stringify({ name: 'Harborlight' }),
    });
    ws = ((await made.json()) as { workspace: { id: string } }).workspace.id;
    const attached = await fetch(`${base}/workspaces/${ws}/apps`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...BOARD() },
      body: JSON.stringify({ docId: 'riverbend-map', origin: `http://127.0.0.1:${page.port}` }),
    });
    doc = ((await attached.json()) as { docId: string }).docId;
    const signed = signedInPerson(handle, dataDir, base, {
      email: 'riverbend@harborlight.example',
      name: 'Riverbend',
    });
    riverbend = { id: signed.user.id, headers: signed.headers };
  });
  afterAll(async () => {
    await handle.stop();
    page.stop(true);
    resetOwnerIdentities();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const frameSrc = async (reader: Record<string, string>): Promise<URL> => {
    const host = await fetch(`${base}/workspaces/${ws}/apps/${doc}/`, {
      headers: {
        ...BOARD(),
        'sec-fetch-dest': 'document',
        ...(reader.cookie ? { cookie: reader.cookie } : {}),
      },
    });
    expect(host.status).toBe(200);
    const src = /data-src="([^"]+)"/.exec(await host.text())?.[1]?.replace(/&amp;/g, '&') ?? '';
    expect(src).toContain('cw-ft=');
    return new URL(src);
  };
  const seedOf = async (src: URL): Promise<AppStateSeed> => {
    const iframe = { ...FRAMES(), 'sec-fetch-dest': 'iframe' };
    const traded = await fetch(`${base}${src.pathname}${src.search}`, {
      headers: iframe,
      redirect: 'manual',
    });
    expect(traded.status).toBe(303);
    const cookie = (traded.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const frame = await fetch(`${base}${traded.headers.get('location')}`, {
      headers: { ...iframe, cookie },
    });
    expect(frame.status).toBe(200);
    const m = new RegExp(
      `<script type="application/json" ${APP_STATE_SEED_ATTR}>([^<]*)</script>`,
    ).exec(await frame.text());
    const seed = parseAppStateSeed(m?.[1]);
    if (!seed) throw new Error('no app state seed in the frame');
    return seed;
  };
  /** The socket as the host page relays it: the board's hostname, the
   *  reader's own cookie, and the relay's mark. */
  const relay = async (seed: AppStateSeed, reader: Record<string, string>) => {
    const url = `ws://127.0.0.1:${handle.port}${seed.socket}?token=${encodeURIComponent(seed.token)}&cw-via=mock-frame`;
    const sock = new WebSocket(url, {
      headers: { origin: base, ...(reader.cookie ? { cookie: reader.cookie } : {}) },
    } as unknown as string[]);
    const frames: Record<string, unknown>[] = [];
    sock.addEventListener('message', (ev) => {
      if (typeof ev.data === 'string') frames.push(JSON.parse(ev.data));
    });
    await waitFor(() => frames.some((f) => f.type === 'ready'), { describe: 'ready' });
    return { sock, frames };
  };

  it('gives a signed-in editor an editing token, and their write lands', async () => {
    const seed = await seedOf(await frameSrc(riverbend.headers));
    expect(seed.viewer).toMatchObject({ id: riverbend.id, name: 'Riverbend', role: 'edit' });
    const { sock, frames } = await relay(seed, riverbend.headers);
    expect(frames.find((f) => f.type === 'ready')?.canWrite).toBe(true);
    sock.send(JSON.stringify({ type: 'set', path: 'pins', value: ['Saltmarsh quay'], id: 'w1' }));
    await waitFor(() => frames.some((f) => f.type === 'ok' && f.id === 'w1'), {
      describe: 'the write applied',
    });
    sock.close();
  });

  it('gives a host page served to nobody a read-only token', async () => {
    const seed = await seedOf(await frameSrc({}));
    expect(seed.viewer.role).toBe('view');
  });

  it('holds an edit token to its reader at the upgrade: a socket that proves nobody only reads', async () => {
    const { socket } = await seedOf(await frameSrc(riverbend.headers));
    // The editor's edit token, as a leaked or copied one would arrive.
    const { token } = handle.appState.mint(ws, doc, riverbend.id, 'edit');
    const nobody = await relay({ socket, token } as AppStateSeed, {});
    expect(nobody.frames.find((f) => f.type === 'ready')?.canWrite).toBe(false);
    nobody.sock.close();
    // CONTROL: the same token with the editor's own cookie writes.
    const signed = await relay({ socket, token } as AppStateSeed, riverbend.headers);
    expect(signed.frames.find((f) => f.type === 'ready')?.canWrite).toBe(true);
    signed.sock.close();
  });

  it('gives a ticket that carries no app state grant a read-only token', async () => {
    // CONTROL: the same path with a ticket minted with no grant; the cookie
    // alone, not the frame hostname, is what made the editor's token edit.
    const src = new URL(`http://frames.localhost:${handle.port}/workspaces/${ws}/apps/${doc}/`);
    src.searchParams.set('cw-frame', '1');
    src.searchParams.set(
      'cw-ft',
      mintFrameTicket(frameKeys(loadCookieKey(dataDir)).ticket, 'frames.localhost', ws),
    );
    expect((await seedOf(src)).viewer.role).toBe('view');
  });
});
