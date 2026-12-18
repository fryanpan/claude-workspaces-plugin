/**
 * A second poster beside the inbox reader, through the real server.
 *
 * `posterAgentIds` lists the agents that may post rows besides the reader.
 * Each is proved exactly as the reader is — on this machine, with its own
 * token, always — and each may take a row off Bryan's list as handled
 * elsewhere. That dismiss is a history entry by `agent`, and Bryan's Undo
 * or Bring back reopens the row. The order of the list is the reader's alone.
 * The owner is proven as in `inbox-routes.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type JSONWebKeySet, type JWK, SignJWT, exportJWK } from 'jose';
import { resetOwnerIdentities } from '../src/actor-identity.ts';
import { InboxStore } from '../src/inbox/store.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { ACCESS_SHARE_CONFIG, mockCfApi } from './access-share.ts';
import { row } from './inbox-fixtures.ts';
import { landingFrames } from './landing-frames.ts';
import { signingKeyPair } from './signing-key.ts';
import { waitFor } from './wait-for.ts';

const TEAM_DOMAIN = 'test.cloudflareaccess.com';
const KID = 'inbox-posters-kid';
const OWNER_AUD = 'aud-owner-app';
const OWNER_HOST = 'workspaces.harborlight.test';
const OWNER_EMAIL = ['owner', 'harborlight.test'].join('@');
const SAME_ORIGIN = { origin: `https://${OWNER_HOST}`, 'sec-fetch-site': 'same-origin' };
const READER = 'agent-reader';
const POSTER = 'agent-saltmarsh';
const UNLISTED = 'agent-riverbend';

let jwks: JSONWebKeySet;
let signJwt: (email: string) => Promise<string>;
let handle: ServerHandle;
let root: string;
let dataDir: string;
let base: string;
let callerIs: string | null = null;

const req = (path: string, host: string, init: RequestInit = {}) =>
  fetch(`${base}${path}`, {
    redirect: 'manual',
    ...init,
    headers: { host, ...((init.headers as Record<string, string>) ?? {}) },
  });
const local = () => `localhost:${handle.port}`;

async function tokenFor(agentId: string): Promise<string> {
  callerIs = agentId;
  const res = await req(`/api/agents/${agentId}/token`, local());
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

async function postAs(agentId: string, body: Record<string, unknown>, token?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const t = token ?? (await tokenFor(agentId));
  if (t) headers.authorization = `Bearer ${t}`;
  return req('/inbox/rows', local(), {
    method: 'POST',
    headers,
    body: JSON.stringify({ agentId, ...body }),
  });
}

const ownerHeaders = async (browser: Record<string, string> = SAME_ORIGIN) => ({
  'cf-ray': '8a1b2c3d4e5f-SJC',
  'x-forwarded-proto': 'https',
  'cf-access-jwt-assertion': await signJwt(OWNER_EMAIL),
  ...browser,
});

const landing = async () =>
  (await req('/', OWNER_HOST, { headers: await ownerHeaders({}) })).text();

const tap = async (id: string, action: string) =>
  req(`/inbox/rows/${id}/state`, OWNER_HOST, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(await ownerHeaders()) },
    body: JSON.stringify({ action }),
  });

/** The stored row for a thread, read back from the file the server wrote. */
const stored = (dedupeKey: string) =>
  new InboxStore(dataDir).list().find((r) => r.dedupeKey === dedupeKey);

const live = (over: Record<string, unknown> = {}) =>
  row({ receivedAt: Date.now() - 25 * 60_000, ...over });

const writeConfig = (config: unknown) =>
  writeFileSync(join(dataDir, 'inbox', 'config.json'), JSON.stringify(config));

beforeAll(async () => {
  const { publicKey, privateKey } = await signingKeyPair();
  const publicJwk = (await exportJWK(publicKey)) as JWK;
  publicJwk.kid = KID;
  publicJwk.alg = 'RS256';
  publicJwk.use = 'sig';
  jwks = { keys: [publicJwk] };
  signJwt = (email) =>
    new SignJWT({ email })
      .setProtectedHeader({ alg: 'RS256', kid: KID })
      .setIssuer(`https://${TEAM_DOMAIN}`)
      .setAudience(OWNER_AUD)
      .setIssuedAt()
      .setExpirationTime(Math.floor(Date.now() / 1000) + 600)
      .setSubject('cf-access-inbox-posters')
      .sign(privateKey);

  root = mkdtempSync(join(tmpdir(), 'inbox-posters-'));
  dataDir = join(root, 'data');
  mkdirSync(join(dataDir, 'inbox'), { recursive: true });
  writeConfig({ readerAgentId: READER, posterAgentIds: [POSTER] });
  handle = createServer({
    port: 0,
    dataDir,
    cfAccess: { teamDomain: TEAM_DOMAIN, audience: OWNER_AUD, jwks },
    shareLinkHosts: ['share.harborlight.test'],
    shareLinkAudience: 'aud-share-app',
    share: { config: ACCESS_SHARE_CONFIG, cfApi: mockCfApi() },
    proxiedTrustedHosts: [OWNER_HOST],
    proxiedTrustedEmails: [OWNER_EMAIL],
    ownerEmail: OWNER_EMAIL,
    identifyAgentCaller: async () => ({ ok: true, agentId: callerIs, via: 'session' }),
    inboxTransport: { ready: () => false, send: async () => ({ ok: false, error: 'unused' }) },
  });
  base = `http://127.0.0.1:${handle.port}`;
});

afterAll(async () => {
  await handle.stop();
  rmSync(root, { recursive: true, force: true });
  resetOwnerIdentities();
});

describe('a second listed poster', () => {
  const pick = live({ purpose: 'Asks about a Harborlight platform role' });
  const key = pick.dedupeKey as string;

  it('posts a row, and does not stamp the reader’s Last checked', async () => {
    const res = await postAs(POSTER, { pass: 'js-1', rows: [pick] });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, accepted: 1, created: 1 });
    const page = await landing();
    expect(page).toContain('Asks about a Harborlight platform role');
    expect(page).toContain('Not checked yet');
  });

  it('dismisses a row as handled elsewhere, with no rows in the pass', async () => {
    const res = await postAs(POSTER, {
      pass: 'js-2',
      rows: [],
      dismiss: [
        { dedupeKey: key, reason: 'handled-elsewhere' },
        { dedupeKey: 'gmail:nosuchthread', reason: 'handled-elsewhere' },
        { dedupeKey: key, reason: 'spam' },
      ],
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { dismissed: unknown }).dismissed).toEqual([
      { index: 0, result: 'dismissed' },
      { index: 1, result: 'not-found' },
      { index: 2, result: 'reason must be handled-elsewhere' },
    ]);
    const r = stored(key);
    expect(r?.state).toBe('dismissed');
    expect(r?.dismissReason).toBe('handled-elsewhere');
    expect(r?.history.at(-1)).toMatchObject({
      from: 'open',
      to: 'dismissed',
      by: 'agent',
      agentId: POSTER,
    });
    // Off the open list, in the fold he can bring it back from.
    expect(await landing()).toContain('Show 1 removed');
  });

  it('a second dismiss of a retired row changes nothing', async () => {
    const res = await postAs(READER, {
      pass: 'rd-1',
      rows: [],
      dismiss: [{ dedupeKey: key, reason: 'handled-elsewhere' }],
    });
    expect(((await res.json()) as { dismissed: unknown }).dismissed).toEqual([
      { index: 0, result: 'not-open' },
    ]);
    expect(stored(key)?.history.filter((h) => h.by === 'agent')).toHaveLength(1);
  });

  it('Bryan’s Undo reopens the row a poster dismissed', async () => {
    const id = stored(key)?.id ?? '';
    const res = await tap(id, 'undo');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id, state: 'open' });
    expect(stored(key)?.history.at(-1)).toMatchObject({ by: 'owner', why: 'undo', to: 'open' });
  });

  it('refuses an unlisted agent, holding its own valid token', async () => {
    const res = await postAs(UNLISTED, {
      pass: 'x',
      rows: [],
      dismiss: [{ dedupeKey: key, reason: 'handled-elsewhere' }],
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe('not-the-inbox-reader');
    expect(stored(key)?.state).toBe('open');
  });

  it('refuses a listed poster with no token, or another agent’s token', async () => {
    const none = await postAs(POSTER, { pass: 'x', rows: [live()] }, '');
    expect(none.status).toBe(401);
    const theirs = await tokenFor(UNLISTED);
    const wrong = await postAs(
      POSTER,
      { pass: 'x', rows: [], dismiss: [{ dedupeKey: key, reason: 'handled-elsewhere' }] },
      theirs,
    );
    expect(wrong.status).toBe(403);
    expect(stored(key)?.state).toBe('open');
  });

  it('refuses a dismiss of a thread the same pass posts', async () => {
    const again = live({ dedupeKey: key });
    const res = await postAs(POSTER, {
      pass: 'js-3',
      rows: [again],
      dismiss: [{ dedupeKey: key, reason: 'handled-elsewhere' }],
    });
    expect(((await res.json()) as { dismissed: unknown }).dismissed).toEqual([
      { index: 0, result: 'posted in this pass' },
    ]);
    expect(stored(key)?.state).toBe('open');
  });
});

describe('the old config shape', () => {
  it('a readerAgentId-only file lets the reader post and nobody else', async () => {
    writeConfig({ readerAgentId: READER });
    const reader = await postAs(READER, { pass: 'rd-2', rows: [live()] });
    expect(reader.status).toBe(200);
    expect(await landing()).not.toContain('Not checked yet');
    const was = await postAs(POSTER, { pass: 'js-4', rows: [live()] });
    expect(was.status).toBe(403);
    writeConfig({ readerAgentId: READER, posterAgentIds: [POSTER] });
  });
});

describe('an open workspaces list', () => {
  it('hears a row posted elsewhere, and a tap made on another device', async () => {
    const feed = landingFrames(await req('/landing/events:stream', local()));
    try {
      const msg = live({ purpose: 'Asks about the Saltmarsh rota' });
      expect((await postAs(POSTER, { pass: 'live-1', rows: [msg] })).status).toBe(200);
      await waitFor(() => feed.parts().has('inbox'), { describe: 'an inbox frame for the post' });
      expect(await landing()).toContain('Asks about the Saltmarsh rota');
      const id = stored(msg.dedupeKey as string)?.id ?? '';
      feed.parts().clear();
      expect((await tap(id, 'remove')).status).toBe(200);
      await waitFor(() => feed.parts().has('inbox'), { describe: 'an inbox frame for the tap' });
    } finally {
      feed.stop();
    }
  });
});

describe('the order of the list', () => {
  const rows = [
    live({ purpose: 'Asks for the Harborlight map' }),
    live({ purpose: 'Asks for the Riverbend keys' }),
  ];
  const keys = rows.map((r) => r.dedupeKey as string);
  const order = () => new InboxStore(dataDir).order()?.keys;
  /** The reader reads its whole list, which is one page here. */
  const readAll = async () => {
    const res = await req(`/inbox/rows?agentId=${READER}`, local(), {
      headers: { authorization: `Bearer ${await tokenFor(READER)}` },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).not.toHaveProperty('nextOffset');
  };

  it('is not taken before the reader has read the whole list', async () => {
    const res = await postAs(READER, { pass: 'o-0', rows, order: keys });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      accepted: 2,
      order: { placed: 0, reason: 'no-full-read' },
    });
    expect(order()).toBeUndefined();
  });

  it('is the reader’s to set, with no rows, and Home follows it', async () => {
    expect((await postAs(READER, { pass: 'o-1', rows })).status).toBe(200);
    await readAll();
    for (const given of [keys, [...keys].reverse()]) {
      const res = await postAs(READER, { pass: 'o-2', rows: [], order: [...given, 'gmail:none'] });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ accepted: 0, order: { placed: 2, ignored: 1 } });
      const page = await landing();
      const at = given.map((k) => page.indexOf(`data-row="${stored(k)?.id}"`));
      expect(at[0]).toBeGreaterThan(-1);
      expect(at[0]).toBeLessThan(at[1] ?? -1);
    }
  });

  it('is refused by name from another poster, and nothing it sent is stored', async () => {
    const before = order();
    const row = live({ purpose: 'Asks about a Saltmarsh role' });
    const res = await postAs(POSTER, { pass: 'o-3', rows: [row], order: keys });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe('order-is-the-readers');
    expect(order()).toEqual(before);
    expect(stored(row.dedupeKey as string)).toBeUndefined();
  });

  it('may name a row of its own pass, and not one its pass dismisses', async () => {
    const fresh = live({ purpose: 'Asks to move the Saltmarsh walk' });
    await readAll();
    const res = await postAs(READER, {
      pass: 'o-4',
      rows: [fresh],
      dismiss: [{ dedupeKey: keys[0], reason: 'handled-elsewhere' }],
      order: [keys[0], fresh.dedupeKey],
    });
    expect(await res.json()).toMatchObject({ order: { placed: 1, ignored: 1 } });
    expect(order()).toEqual([fresh.dedupeKey as string]);
  });

  it('must be a list of 1 to 40', async () => {
    for (const bad of ['gmail:a', [], Array.from({ length: 41 }, (_, i) => `gmail:${i}`)]) {
      const res = await postAs(READER, { pass: 'o-5', rows: [], order: bad });
      expect(res.status).toBe(400);
    }
  });
});
