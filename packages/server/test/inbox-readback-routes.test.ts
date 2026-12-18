/**
 * `GET /inbox/rows` through the real server: the inbox reader alone reads
 * its list back, with its own token, on this machine. Everyone else is
 * refused before a row is read, and the private and retired boards of a real
 * server are absent from the answer. What the answer holds, field by field,
 * is `inbox-readback.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type JSONWebKeySet, type JWK, SignJWT, exportJWK } from 'jose';
import { resetOwnerIdentities } from '../src/actor-identity.ts';
import type { InboxReadback } from '../src/inbox/readback.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { ACCESS_SHARE_CONFIG, mockCfApi } from './access-share.ts';
import { row } from './inbox-fixtures.ts';
import { signingKeyPair } from './signing-key.ts';

const TEAM_DOMAIN = 'test.cloudflareaccess.com';
const KID = 'inbox-readback-kid';
const SHARE_AUD = 'aud-share-app';
const OWNER_AUD = 'aud-owner-app';
const SHARE_HOST = 'share.harborlight.test';
const OWNER_HOST = 'workspaces.harborlight.test';
const OWNER_EMAIL = ['owner', 'harborlight.test'].join('@');
const MEMBER = ['bob', 'riverbend.example'].join('@');
const READER = 'agent-reader';
const POSTER = 'agent-saltmarsh';
const OTHER = 'agent-riverbend';
const PERSON = { id: 'person-bob', name: 'Bob', kind: 'person' };
const TEXT = 'Meet at the Riverbend boathouse at nine';

let jwks: JSONWebKeySet;
let signJwt: (aud: string, email: string) => Promise<string>;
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
const bearer = async (agentId: string) => ({ authorization: `Bearer ${await tokenFor(agentId)}` });

const readAs = (agentId: string, headers: Record<string, string> = {}, host = local()) =>
  req(`/inbox/rows?agentId=${agentId}`, host, { headers });
const errorOf = async (res: Response) => ((await res.json()) as { error: string }).error;

const sendLocal = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  req(path, local(), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

const writeConfig = (config: unknown) =>
  writeFileSync(join(dataDir, 'inbox', 'config.json'), JSON.stringify(config));

beforeAll(async () => {
  const { publicKey, privateKey } = await signingKeyPair();
  const publicJwk = (await exportJWK(publicKey)) as JWK;
  publicJwk.kid = KID;
  publicJwk.alg = 'RS256';
  publicJwk.use = 'sig';
  jwks = { keys: [publicJwk] };
  signJwt = (aud, email) =>
    new SignJWT({ email })
      .setProtectedHeader({ alg: 'RS256', kid: KID })
      .setIssuer(`https://${TEAM_DOMAIN}`)
      .setAudience(aud)
      .setIssuedAt()
      .setExpirationTime(Math.floor(Date.now() / 1000) + 600)
      .setSubject('cf-access-inbox-readback')
      .sign(privateKey);

  root = mkdtempSync(join(tmpdir(), 'inbox-readback-routes-'));
  dataDir = join(root, 'data');
  mkdirSync(join(dataDir, 'inbox'), { recursive: true });
  writeConfig({ readerAgentId: READER, posterAgentIds: [POSTER] });
  handle = createServer({
    port: 0,
    dataDir,
    cfAccess: { teamDomain: TEAM_DOMAIN, audience: OWNER_AUD, jwks },
    shareLinkHosts: [SHARE_HOST],
    shareLinkAudience: SHARE_AUD,
    share: { config: ACCESS_SHARE_CONFIG, cfApi: mockCfApi() },
    proxiedTrustedHosts: [OWNER_HOST],
    proxiedTrustedEmails: [OWNER_EMAIL],
    ownerEmail: OWNER_EMAIL,
    identifyAgentCaller: async () => ({ ok: true, agentId: callerIs, via: 'session' }),
    inboxTransport: { ready: () => false, send: async () => ({ ok: false, error: 'unused' }) },
  });
  base = `http://127.0.0.1:${handle.port}`;
  const posted = await sendLocal(
    '/inbox/rows',
    {
      agentId: READER,
      pass: 'pass-1',
      rows: [
        row({
          purpose: 'Asks where to meet',
          body: TEXT,
          receivedAt: Date.now() - 25 * 60_000,
        }),
      ],
    },
    await bearer(READER),
  );
  expect(posted.status).toBe(200);
});

afterAll(async () => {
  await handle.stop();
  rmSync(root, { recursive: true, force: true });
  resetOwnerIdentities();
});

describe('the reader', () => {
  it('reads its open rows back, uncached, with no message text', async () => {
    const res = await readAs(READER, await bearer(READER));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const text = await res.text();
    expect(text).not.toContain('boathouse');
    const out = JSON.parse(text) as InboxReadback;
    expect(out.open.map((r) => [r.purpose, r.place])).toEqual([['Asks where to meet', 'top']]);
  });

  it('skips the open rows its offset names, and is refused a bad one', async () => {
    const at = async (offset: string) =>
      req(`/inbox/rows?agentId=${READER}&offset=${offset}`, local(), {
        headers: await bearer(READER),
      });
    expect(((await (await at('0')).json()) as InboxReadback).open).toHaveLength(1);
    expect(((await (await at('1')).json()) as InboxReadback).open).toHaveLength(0);
    for (const bad of ['-1', '1.5', 'two', '', '10000', '1e3']) {
      const res = await at(bad);
      expect([bad, res.status]).toEqual([bad, 400]);
      expect(await errorOf(res)).toContain('offset');
    }
  });
});

describe('everyone else is refused', () => {
  const refused = async (res: Response, status: number, error?: string) => {
    const text = await res.clone().text();
    expect(text).not.toContain('Asks where to meet');
    expect(res.status).toBe(status);
    if (error) expect(await errorOf(res)).toBe(error);
  };

  it('the reader’s id with no token, or with another agent’s', async () => {
    await refused(await readAs(READER), 401);
    await refused(await readAs(READER, { authorization: 'Bearer at1.forged.token' }), 403);
    await refused(await readAs(READER, await bearer(OTHER)), 403);
  });

  it('a listed poster and an unlisted agent, each with its own valid token', async () => {
    await refused(await readAs(POSTER, await bearer(POSTER)), 403, 'not-the-inbox-reader');
    await refused(await readAs(OTHER, await bearer(OTHER)), 403, 'not-the-inbox-reader');
  });

  it('a request that names no agent', async () => {
    await refused(await req('/inbox/rows', local(), { headers: await bearer(READER) }), 400);
  });

  it('the reader’s token through the edge, and from a page', async () => {
    const token = await bearer(READER);
    await refused(await readAs(READER, { ...token, 'cf-ray': '8a1b2c3d4e5f-SJC' }), 403);
    await refused(
      await readAs(READER, { ...token, origin: base, 'sec-fetch-site': 'same-origin' }),
      403,
    );
  });

  it('the owner through the tunnel, and a share visitor', async () => {
    const edge = { 'cf-ray': '8a1b2c3d4e5f-SJC', 'x-forwarded-proto': 'https' };
    const owner = { ...edge, 'cf-access-jwt-assertion': await signJwt(OWNER_AUD, OWNER_EMAIL) };
    await refused(await readAs(READER, owner, OWNER_HOST), 403);
    const visitor = { ...edge, 'cf-access-jwt-assertion': await signJwt(SHARE_AUD, MEMBER) };
    const shared = await readAs(READER, visitor, SHARE_HOST);
    expect(shared.status).toBeGreaterThanOrEqual(400);
    expect(shared.status).toBeLessThan(500);
    expect(await shared.text()).not.toContain('Asks where to meet');
  });

  it('every agent while no reader is configured', async () => {
    const token = await bearer(POSTER);
    writeConfig({ posterAgentIds: [POSTER] });
    try {
      await refused(await readAs(POSTER, token), 503, 'inbox-reader-unset');
    } finally {
      writeConfig({ readerAgentId: READER, posterAgentIds: [POSTER] });
    }
  });
});

describe('the boards', () => {
  it('are Home’s, without a locked, a local-only or a retired one', async () => {
    const make = (name: string) => {
      const { id } = handle.tasks.createWorkspace(name);
      expect(handle.tasks.addGoal(id, { title: `${name} goal` }, { actor: PERSON }).ok).toBe(true);
      return id;
    };
    const open = make('Harborlight');
    const locked = make('Riverbend locked');
    const localOnly = make('Saltmarsh records');
    const retired = make('Riverbend retired');
    const boards = async () => {
      const res = await readAs(READER, await bearer(READER));
      expect(res.status).toBe(200);
      return ((await res.json()) as InboxReadback).boards;
    };
    const ids = async () => (await boards()).map((b) => b.workspaceId);
    // CONTROL: all four are listed until each is marked.
    const before = await ids();
    for (const id of [open, locked, localOnly, retired]) expect(before).toContain(id);

    const lock = { workspaceId: locked, locked: true, reason: 'private', actor: PERSON };
    expect((await sendLocal('/api/share/lock', lock)).status).toBe(200);
    const folder = join(root, 'saltmarsh-records');
    mkdirSync(folder);
    writeFileSync(join(folder, 'README.md'), '# Saltmarsh records\n\nKept here.\n');
    const bound = await sendLocal('/workspaces', {
      folderPath: folder,
      hubWorkspaceId: localOnly,
      privacy: 'local-only',
    });
    expect(bound.ok).toBe(true);
    expect(handle.tasks.setWorkspaceRetired(retired, true, { actor: PERSON }).ok).toBe(true);

    const after = await ids();
    expect(after).toContain(open);
    for (const id of [locked, localOnly, retired]) expect(after).not.toContain(id);
    expect((await boards()).find((b) => b.workspaceId === open)?.goals.map((g) => g.title)).toEqual(
      ['Harborlight goal'],
    );
  });
});
