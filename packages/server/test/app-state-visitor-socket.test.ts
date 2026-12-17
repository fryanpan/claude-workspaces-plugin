/**
 * A share visitor's app state socket is held to their membership as it is at
 * the upgrade, whatever role their token names, and by the same rule the
 * frame's serve uses: a commenter writes nothing on a board that enforces
 * roles, and writes on a report-only board, where they edit doc text too.
 *
 * Real server on the share host, a visitor proved by a Cloudflare Access
 * token (`access-share.ts`), house names.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appStateSocketPath } from '../src/app-state/seed.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { accessHarness } from './access-share.ts';
import { waitFor } from './wait-for.ts';

setDefaultTimeout(30_000);

const SHARE_HOST = 'share.example.test';
const SHARE_AUD = 'aud-app-state-visitor';
const VISITOR = 'riverbend@example.com';

describe('a share visitor’s app state socket', () => {
  let handle: ServerHandle;
  let dataDir = '';
  let ws = '';
  let doc = '';
  let visitorHeaders: Record<string, string> = {};
  let viewerId = '';
  let page: ReturnType<typeof Bun.serve>;

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'app-state-visitor-'));
    const access = await accessHarness(VISITOR);
    const jwt = await access.signJwt(SHARE_AUD);
    page = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () =>
        new Response('<html><head><script src="/widget/app-state.js"></script></head></html>', {
          headers: { 'content-type': 'text/html' },
        }),
    });
    handle = createServer({
      port: 0,
      dataDir,
      requireSignInToWrite: false,
      ...access.serverOptions,
      shareLinkHosts: [SHARE_HOST],
      shareLinkAudience: SHARE_AUD,
    });
    const base = `http://127.0.0.1:${handle.port}`;
    const local = async (path: string, payload: unknown) => {
      const res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { host: `localhost:${handle.port}`, 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      expect(res.ok).toBe(true);
      return (await res.json()) as Record<string, unknown>;
    };
    ws = ((await local('/workspaces', { name: 'Harborlight' })) as { workspace: { id: string } })
      .workspace.id;
    doc = String(
      (
        await local(`/workspaces/${ws}/apps`, {
          docId: 'riverbend-map',
          origin: `http://127.0.0.1:${page.port}/`,
        })
      ).docId,
    );
    handle.shareLinks.addToAudience(ws, ['@example.com'], 'Harborlight');
    const minted = (await local('/api/share/workspace', { workspaceId: ws })) as {
      link: { linkId: string };
    };
    const cf = { 'cf-ray': '8a1b2c3d4e5f-SJC', 'cf-access-jwt-assertion': jwt };
    const redeemed = await fetch(`${base}/s/${minted.link.linkId}`, {
      redirect: 'manual',
      headers: { host: SHARE_HOST, ...cf },
    });
    expect(redeemed.status).toBe(302);
    const cookie = (redeemed.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    visitorHeaders = { ...cf, ...(cookie ? { cookie } : {}) };
    viewerId = 'p-riverbend';
  });

  afterAll(async () => {
    await handle.stop();
    page.stop(true);
    rmSync(dataDir, { recursive: true, force: true });
  });

  /** A socket opened by the visitor with an EDIT token, held open. */
  const openSocket = async () => {
    const { token } = handle.appState.mint(ws, doc, viewerId, 'edit');
    const url = `ws://127.0.0.1:${handle.port}${appStateSocketPath(ws, doc)}?token=${encodeURIComponent(token)}`;
    const sock = new WebSocket(url, {
      headers: { host: SHARE_HOST, origin: `http://${SHARE_HOST}`, ...visitorHeaders },
    } as unknown as string[]);
    const frames: Record<string, unknown>[] = [];
    sock.addEventListener('message', (ev) => {
      if (typeof ev.data === 'string') frames.push(JSON.parse(ev.data));
    });
    await waitFor(() => frames.find((f) => f.type === 'ready'), { describe: 'ready' });
    /** Push one pin and wait for this write's answer: `ok` or the error code. */
    const write = async (id: string): Promise<unknown> => {
      sock.send(JSON.stringify({ type: 'push', path: 'pins', value: 'Saltmarsh quay', id }));
      const answer = await waitFor(() => frames.find((f) => f.id === id), {
        describe: `write ${id} answered`,
      });
      return answer.type === 'ok' ? 'ok' : answer.code;
    };
    return { sock, frames, write };
  };

  /** What a socket opened by the visitor with an EDIT token says at ready,
   *  and how it answers a write. */
  const tryWrite = async (): Promise<{ canWrite: unknown; write: unknown }> => {
    const s = await openSocket();
    const write = await s.write('w1');
    s.sock.close();
    return { canWrite: s.frames.find((f) => f.type === 'ready')?.canWrite, write };
  };

  it('writes as an editing member (the control)', async () => {
    expect(await tryWrite()).toEqual({ canWrite: true, write: 'ok' });
  });

  it('only reads as a commenter on a board that enforces roles, edit token or not', async () => {
    expect(handle.shareLinks.setMemberRole(ws, VISITOR, 'member', 'comment')).toBe(true);
    expect(handle.shareLinks.rolesModeOf(ws)).toBe('enforce');
    expect(await tryWrite()).toEqual({ canWrite: false, write: 'read_only' });
  });

  it('writes as a commenter on a report-only board, as the serve said it could', async () => {
    handle.shareLinks.setRolesMode(ws, 'report-only');
    try {
      expect(await tryWrite()).toEqual({ canWrite: true, write: 'ok' });
    } finally {
      handle.shareLinks.setRolesMode(ws, 'enforce');
    }
  });
  it('stops writing on an open socket once the member is demoted, with no reconnect', async () => {
    expect(handle.shareLinks.setMemberRole(ws, VISITOR, 'member')).toBe(true);
    const s = await openSocket();
    try {
      expect(await s.write('before')).toBe('ok');
      // Straight to the store: no route hangs the socket up, so the open
      // socket itself has to notice.
      expect(handle.shareLinks.setMemberRole(ws, VISITOR, 'member', 'view')).toBe(true);
      expect(await s.write('after')).toBe('read_only');
      // The page is told in place, as it is at a connect.
      expect(s.frames.filter((f) => f.type === 'ready').at(-1)?.canWrite).toBe(false);
      expect(s.sock.readyState).toBe(WebSocket.OPEN);
    } finally {
      s.sock.close();
      handle.shareLinks.setMemberRole(ws, VISITOR, 'member');
    }
  });

  it('stops a commenter writing on an open socket when the board starts enforcing roles', async () => {
    expect(handle.shareLinks.setMemberRole(ws, VISITOR, 'member', 'comment')).toBe(true);
    handle.shareLinks.setRolesMode(ws, 'report-only');
    const s = await openSocket();
    try {
      expect(await s.write('before')).toBe('ok');
      // The owner's own route, which hangs up no socket: the mode is read per
      // frame on a doc socket, so an open app state socket has to follow it.
      const res = await fetch(`http://127.0.0.1:${handle.port}/workspaces/${ws}/roles-mode`, {
        method: 'POST',
        headers: { host: `localhost:${handle.port}`, 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'enforce' }),
      });
      expect(res.status).toBe(200);
      expect(await s.write('after')).toBe('read_only');
    } finally {
      s.sock.close();
      handle.shareLinks.setRolesMode(ws, 'enforce');
      handle.shareLinks.setMemberRole(ws, VISITOR, 'member');
    }
  });
});
