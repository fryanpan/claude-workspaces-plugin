/**
 * A mock's frame asked for without its ticket (`FRAME_GRANT_PARAM`): the
 * address says what the host page's ticket would grant, and only a frame
 * cookie that grants exactly that answers it. Driven through a real server as
 * a browser drives it. The client's half, which asks again with the ticket, is
 * `packages/widget/test/mock-frame-address.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APP_VOICE_SEED_ATTR } from '@claude-workspaces/core/app-voice';
import { resetOwnerIdentities } from '../src/actor-identity.ts';
import { type FrameAppState, frameKeys, mintFrameTicket } from '../src/frame-ticket.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { loadCookieKey } from '../src/share/link-session.ts';
import { signedInPerson } from './signed-in-person.ts';

const OWNER_EMAIL = 'owner@harborlight.test';

describe("a mock's frame asked for without its ticket", () => {
  let handle: ServerHandle;
  let dataDir: string;
  let base = '';
  let ws = '';
  let mock = '';
  let owner: Record<string, string> = {};
  let alice: Record<string, string> = {};
  const BOARD = () => ({ host: `127.0.0.1:${handle.port}` });

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'frame-grant-'));
    // Port 0 picks one, and the frame origin names the port.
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
    const post = async (path: string, body: unknown) =>
      (
        await fetch(`${base}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...BOARD() },
          body: JSON.stringify(body),
        })
      ).json();
    const made = (await post('/workspaces', { name: 'Harborlight' })) as {
      workspace: { id: string };
    };
    ws = made.workspace.id;
    const file = join(dataDir, 'tides.html');
    writeFileSync(
      file,
      '<!doctype html><html><head><script src="/widget/app-voice.js"></script></head>' +
        '<body><h1>Saltmarsh tides</h1></body></html>',
    );
    const doc = { docId: 'tides', type: 'mockup', sourceUrl: file };
    mock = ((await post(`/workspaces/${ws}/docs`, doc)) as { docId: string }).docId;
    await post(`/workspaces/${ws}/docs:attach`, { docId: mock });
    owner = signedInPerson(handle, dataDir, base, { email: OWNER_EMAIL, name: 'Bryan' }).headers;
    alice = signedInPerson(handle, dataDir, base, { email: 'alice@harborlight.example' }).headers;
  });
  afterAll(async () => {
    await handle.stop();
    resetOwnerIdentities();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const onFrames = (path: string, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, {
      headers: { host: `frames.localhost:${handle.port}`, 'sec-fetch-dest': 'iframe', ...headers },
      redirect: 'manual',
    });
  /** The two addresses the host page hands `reader`, as paths. */
  const addresses = async (reader: Record<string, string>) => {
    const html = await (
      await fetch(`${base}/workspaces/${ws}/mockups/${mock}?v=1&cw-fg=voice`, {
        headers: { ...BOARD(), ...(reader.cookie ? { cookie: reader.cookie } : {}) },
      })
    ).text();
    const path = (attr: string): string => {
      const raw = new RegExp(` ${attr}="([^"]+)"`).exec(html)?.[1] ?? '';
      const u = new URL(raw.replace(/&amp;/g, '&'));
      return u.pathname + u.search;
    };
    return { plain: path('data-plain-src'), withTicket: path('data-src') };
  };
  const cookieOf = (res: Response) => (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  /** The cookie an app door's ticket leaves, which the board's mocks share. */
  const fromDoor = async (grant: { voice?: boolean; member?: string; state?: FrameAppState }) => {
    const ticket = mintFrameTicket(
      frameKeys(loadCookieKey(dataDir)).ticket,
      'frames.localhost',
      ws,
      Date.now(),
      grant.voice ?? false,
      grant.member,
      grant.state,
    );
    const at = `/workspaces/${ws}/apps/pilot/?cw-frame=1&cw-ft=${encodeURIComponent(ticket)}`;
    const res = await onFrames(at);
    expect(res.status).toBe(303);
    return cookieOf(res);
  };

  it('says what each reader’s ticket grants, and the ticket ends at the same address', async () => {
    for (const [reader, kind] of [
      [owner, 'voice'],
      [alice, 'read'],
    ] as const) {
      const { plain, withTicket } = await addresses(reader);
      expect(plain).toBe(`/workspaces/${ws}/mockups/${mock}?v=1&cw-frame=1&cw-fg=${kind}`);
      const traded = await onFrames(withTicket);
      expect(traded.status).toBe(303);
      expect(traded.headers.get('location')).toBe(plain);
      const frame = await onFrames(plain, { cookie: cookieOf(traded) });
      expect(frame.status).toBe(200);
      expect((await frame.text()).includes(APP_VOICE_SEED_ATTR)).toBe(kind === 'voice');
      // A page with a voice token gets a new one each time.
      if (kind === 'voice') continue;
      const again = await onFrames(plain, {
        cookie: cookieOf(traded),
        'if-none-match': frame.headers.get('etag') ?? '',
      });
      expect(again.status).toBe(304);
    }
  });

  it('is answered only by a cookie that grants the same', async () => {
    const voice = (await addresses(owner)).plain;
    const read = (await addresses(alice)).plain;
    const state: FrameAppState = { id: 'person-1', name: 'Bob' };
    const answers = async (cookie: string) => [
      (await onFrames(voice, { cookie })).status,
      (await onFrames(read, { cookie })).status,
    ];
    expect(await answers(await fromDoor({ voice: true }))).toEqual([200, 404]);
    expect(await answers(await fromDoor({}))).toEqual([404, 200]);
    expect(await answers(await fromDoor({ member: 'bob@saltmarsh.example' }))).toEqual([404, 404]);
    // The owner's own app door, whose cookie also names them to the app.
    expect(await answers(await fromDoor({ voice: true, state }))).toEqual([200, 404]);
    expect(await answers('')).toEqual([404, 404]);
  });

  it('opens with its ticket after the refusal, which replaces the cookie', async () => {
    const door = await fromDoor({ voice: true });
    const { plain, withTicket } = await addresses(alice);
    const traded = await onFrames(withTicket, { cookie: door });
    const cookie = cookieOf(traded);
    expect(cookie.split('=')[0]).toBe(door.split('=')[0] ?? '');
    const frame = await onFrames(plain, { cookie });
    expect(frame.status).toBe(200);
    expect(await frame.text()).not.toContain(APP_VOICE_SEED_ATTR);
  });

  it('refuses a grant it does not know', async () => {
    const cookie = await fromDoor({ voice: true });
    const at = `/workspaces/${ws}/mockups/${mock}?cw-frame=1`;
    expect((await onFrames(`${at}&cw-fg=all`, { cookie })).status).toBe(404);
    // CONTROL: an address that names none is judged by the cookie alone.
    expect((await onFrames(at, { cookie })).status).toBe(200);
  });
});
