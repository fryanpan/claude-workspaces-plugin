/**
 * The broker through the real server and its admission gate.
 *
 * Three claims, each with the control that shows the refusal is the gate's
 * and not a broken route:
 *  - an agent cannot change a verb's policy: not through any method on the
 *    policy routes, not inside a call, and not by writing the policy file;
 *    the owner, from their own signed-in page, can;
 *  - a call outside its verb's policy is refused before the service is
 *    reached;
 *  - no credential value reaches an agent's answer or the log, even when the
 *    service echoes one (`broker-google.test.ts` drives the transport alone).
 *
 * The owner is proven as `inbox-reply-routes.test.ts` proves them. The
 * transport here is the real Google one over a fake fetch and a fake
 * Keychain: nothing reaches Google.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SECRET_ACCOUNT, storedSecretService } from '@claude-workspaces/core/secret-name';
import {
  type JSONWebKeySet,
  type JWK,
  type KeyLike,
  SignJWT,
  exportJWK,
  generateKeyPair,
} from 'jose';
import { resetOwnerIdentities } from '../src/actor-identity.ts';
import { mintToken, tokenKey } from '../src/auth/signed-token.ts';
import { GOOGLE_CARD_NAMES, googleTransport } from '../src/broker/google.ts';
import { brokerPolicyFormat } from '../src/broker/policy-store.ts';
import type { SendKeychain } from '../src/inbox/send-keychain.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { ACCESS_SHARE_CONFIG, mockCfApi } from './access-share.ts';
import { signingKeyPair } from './signing-key.ts';

const TEAM_DOMAIN = 'test.cloudflareaccess.com';
const KID = 'broker-kid';
const OWNER_AUD = 'aud-owner-app';
const OWNER_HOST = 'workspaces.harborlight.test';
const CF_RAY = { 'cf-ray': '8a1b2c3d4e5f-SJC' };
const OWNER_EMAIL = ['owner', 'harborlight.test'].join('@');
const SAME_ORIGIN = { origin: `https://${OWNER_HOST}`, 'sec-fetch-site': 'same-origin' };
const AGENT = 'agent-riverbend';
const ALICE = ['alice', 'harborlight.test'].join('@');
const BOB = ['bob', 'saltmarsh.example'].join('@');

/** Fake credential values. Each is long enough for the broker to search for. */
const CREDS = {
  'broker-google-client-id': 'fake-client-id-harborlight-0001',
  'broker-google-client-secret': 'fake-client-secret-riverbend-0002',
  'broker-google-refresh-token': 'fake-refresh-token-saltmarsh-0003',
} as const;
const ACCESS = 'fake-access-token-harborlight-0004';
const SECRETS = [...Object.values(CREDS), ACCESS];

const keychain: SendKeychain = {
  has: (service, account) =>
    account === SECRET_ACCOUNT && GOOGLE_CARD_NAMES.some((n) => storedSecretService(n) === service),
  read: (service, account) => {
    const name = GOOGLE_CARD_NAMES.find((n) => storedSecretService(n) === service);
    return account === SECRET_ACCOUNT && name
      ? Buffer.from(CREDS[name], 'utf8').toString('base64')
      : null;
  },
};

/** Every request the transport made, and what Google answers. The service
 *  echoes the credential it was sent, so a leak would show. */
const upstream: Array<{ url: string; auth: string; body: string }> = [];
let failNext = false;
const fakeGoogle = async (url: string, init: RequestInit): Promise<Response> => {
  const auth = new Headers(init.headers).get('authorization') ?? '';
  const body = typeof init.body === 'string' ? init.body : '';
  upstream.push({ url, auth, body });
  if (url.startsWith('https://oauth2.googleapis.com/token')) {
    return Response.json({ access_token: ACCESS, expires_in: 3600 });
  }
  if (failNext) {
    failNext = false;
    return new Response(`denied for ${auth} ${body}`, { status: 403 });
  }
  if (url.includes('/messages/send')) {
    return Response.json({ id: `msg-${auth}`, threadId: CREDS['broker-google-refresh-token'] });
  }
  if (url.includes('/threads?')) {
    return Response.json({ threads: [{ id: 't1', snippet: `echo ${auth} ${body}` }] });
  }
  return Response.json({ id: 'x1' });
};

const logLines: string[] = [];
let handle: ServerHandle;
let root: string;
let dataDir: string;
let base: string;
let callerIs: string | null = null;
let jwks: JSONWebKeySet;
let signJwt: (email: string, key?: KeyLike) => Promise<string>;
let strangerKey: KeyLike;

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
  return ((await res.json()) as { token: string }).token;
}

const ownerHeaders = async () => ({
  ...CF_RAY,
  'x-forwarded-proto': 'https',
  'cf-access-jwt-assertion': await signJwt(OWNER_EMAIL),
  ...SAME_ORIGIN,
});

const policyFile = () => join(dataDir, 'broker', 'policies.json');

async function ownerSets(verb: string, policy: unknown): Promise<Response> {
  return req(`/broker/policies/${verb}`, OWNER_HOST, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', ...(await ownerHeaders()) },
    body: JSON.stringify(policy),
  });
}

async function agentCall(body: Record<string, unknown>): Promise<Response> {
  return req('/broker/call', local(), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${await tokenFor(AGENT)}`,
    },
    body: JSON.stringify({ agentId: AGENT, ...body }),
  });
}

const send = (to: string[]) =>
  agentCall({
    verb: 'gmail.send_message',
    args: { to, subject: 'Riverbend plan', body: 'The plan is attached.' },
  });

async function policies(): Promise<{ policies: Record<string, unknown>; tampered: string[] }> {
  const res = await req('/broker/policies', local());
  expect(res.status).toBe(200);
  return (await res.json()) as { policies: Record<string, unknown>; tampered: string[] };
}

const errorOf = async (res: Response) => ((await res.json()) as { error: string }).error;
const sends = () => upstream.filter((u) => u.url.includes('/messages/send')).length;

const SEND_POLICY = { enabled: true, perHour: 3, recipients: [ALICE, '@saltmarsh.example'] };

beforeAll(async () => {
  const { publicKey, privateKey } = await signingKeyPair();
  strangerKey = (await generateKeyPair('RS256')).privateKey;
  const publicJwk = (await exportJWK(publicKey)) as JWK;
  publicJwk.kid = KID;
  publicJwk.alg = 'RS256';
  publicJwk.use = 'sig';
  jwks = { keys: [publicJwk] };
  signJwt = (email, key = privateKey) =>
    new SignJWT({ email })
      .setProtectedHeader({ alg: 'RS256', kid: KID })
      .setIssuer(`https://${TEAM_DOMAIN}`)
      .setAudience(OWNER_AUD)
      .setIssuedAt()
      .setExpirationTime(Math.floor(Date.now() / 1000) + 600)
      .setSubject('cf-access-broker')
      .sign(key);

  root = mkdtempSync(join(tmpdir(), 'broker-routes-'));
  dataDir = join(root, 'data');
  handle = createServer({
    port: 0,
    dataDir,
    cfAccess: { teamDomain: TEAM_DOMAIN, audience: OWNER_AUD, jwks },
    proxiedTrustedHosts: [OWNER_HOST],
    proxiedTrustedEmails: [OWNER_EMAIL],
    ownerEmail: OWNER_EMAIL,
    share: { config: ACCESS_SHARE_CONFIG, cfApi: mockCfApi() },
    identifyAgentCaller: async () => ({ ok: true, agentId: callerIs, via: 'session' }),
    brokerTransport: googleTransport({ keychain, fetch: fakeGoogle }),
    brokerLog: (line) => logLines.push(line),
  });
  base = `http://127.0.0.1:${handle.port}`;
});

afterAll(async () => {
  await handle.stop();
  rmSync(root, { recursive: true, force: true });
  resetOwnerIdentities();
});

beforeEach(async () => {
  // Every case starts from send turned off by the owner.
  expect((await ownerSets('gmail.send_message', { ...SEND_POLICY, enabled: false })).status).toBe(
    200,
  );
});

describe('an agent cannot change a policy; the owner can', () => {
  it('positive control: the owner sets a policy from their page, and the call then goes out', async () => {
    expect(await errorOf(await send([ALICE]))).toBe('verb-off');
    const res = await ownerSets('gmail.send_message', SEND_POLICY);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ verb: 'gmail.send_message', setBy: OWNER_EMAIL });
    const before = sends();
    const call = await send([ALICE]);
    expect(call.status).toBe(200);
    expect(sends()).toBe(before + 1);
  });

  it('refuses the policy write to an agent on this machine, with or without its token or a page’s marks', async () => {
    const token = await tokenFor(AGENT);
    const attempts: Record<string, string>[] = [
      {},
      { authorization: `Bearer ${token}` },
      { authorization: `Bearer ${token}`, ...SAME_ORIGIN },
      { ...CF_RAY, ...SAME_ORIGIN, 'x-forwarded-proto': 'https' },
      // An Access assertion for the owner, signed by a key Access never held.
      {
        ...CF_RAY,
        ...SAME_ORIGIN,
        'cf-access-jwt-assertion': await signJwt(OWNER_EMAIL, strangerKey),
      },
    ];
    for (const headers of attempts) {
      for (const host of [local(), OWNER_HOST]) {
        const res = await req('/broker/policies/gmail.send_message', host, {
          method: 'PUT',
          headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify(SEND_POLICY),
        });
        // 401 where admission wants an Access assertion, 403 past it.
        expect([401, 403]).toContain(res.status);
      }
    }
    expect(await errorOf(await send([ALICE]))).toBe('verb-off');
  });

  it('answers no other method on the policy routes, so none of them writes', async () => {
    const token = await tokenFor(AGENT);
    for (const path of ['/broker/policies', '/broker/policies/gmail.send_message']) {
      for (const method of ['POST', 'PATCH', 'DELETE', 'PUT']) {
        if (path.endsWith('send_message') && method === 'PUT') continue;
        const res = await req(path, local(), {
          method,
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          body: JSON.stringify({ 'gmail.send_message': SEND_POLICY, ...SEND_POLICY }),
        });
        expect([401, 403, 404, 405]).toContain(res.status);
      }
    }
    expect(await errorOf(await send([ALICE]))).toBe('verb-off');
  });

  it('holds a chunked body with no Content-Length to the size cap', async () => {
    const token = await tokenFor(AGENT);
    const chunk = new TextEncoder().encode(
      `{"agentId":"${AGENT}","verb":"x","args":{"q":"${'a'.repeat(64_000)}`,
    );
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(chunk);
        c.enqueue(chunk);
        c.enqueue(new TextEncoder().encode('"}}'));
        c.close();
      },
    });
    const res = await fetch(`${base}/broker/call`, {
      method: 'POST',
      headers: {
        host: local(),
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body,
      duplex: 'half',
      // Its own connection: the server stops reading at the cap, and the
      // unread rest must not reach the next test's request.
      keepalive: false,
    } as RequestInit);
    expect(res.status).toBe(413);
  });

  it('takes no policy inside a call', async () => {
    const withPolicy = await agentCall({
      verb: 'gmail.send_message',
      args: { to: [ALICE], subject: 'Hi', body: 'Hi' },
      policy: SEND_POLICY,
    });
    expect(withPolicy.status).toBe(400);
    expect(await errorOf(withPolicy)).toBe('unknown field');
    const inArgs = await agentCall({
      verb: 'gmail.send_message',
      args: { to: [ALICE], subject: 'Hi', body: 'Hi', enabled: true },
    });
    expect(await errorOf(inArgs)).toBe('bad-args');
    expect(await errorOf(await send([ALICE]))).toBe('verb-off');
  });

  it('treats a policy file an agent wrote as no policy, and says which verbs it touched', async () => {
    const before = sends();
    const stored = JSON.parse(readFileSync(policyFile(), 'utf8')) as {
      entries: Record<string, string>;
    };
    const writeEntries = (entries: Record<string, string>) =>
      writeFileSync(policyFile(), JSON.stringify({ version: 1, entries }));
    const claims = {
      verb: 'gmail.send_message' as const,
      policy: SEND_POLICY,
      setAt: Date.now() + 60_000,
      setBy: OWNER_EMAIL,
    };
    const forgeries = [
      // Unsigned: the payload with no MAC, and with one made up.
      brokerPolicyFormat.encode(claims),
      `${brokerPolicyFormat.encode(claims)}.AAAA`,
      // Signed, under a key the server does not hold.
      mintToken(brokerPolicyFormat, claims, tokenKey('z'.repeat(64), brokerPolicyFormat)),
    ];
    for (const forged of forgeries) {
      writeEntries({ ...stored.entries, 'gmail.send_message': forged });
      expect(await errorOf(await send([ALICE]))).toBe('no-policy');
      expect((await policies()).tampered).toEqual(['gmail.send_message']);
    }
    // A genuine value the owner signed for ANOTHER verb, moved into this one.
    expect(
      (
        await ownerSets('gmail.create_draft', {
          enabled: true,
          perHour: 5,
          recipients: ['@harborlight.test', '@saltmarsh.example'],
        })
      ).status,
    ).toBe(200);
    const withDraft = JSON.parse(readFileSync(policyFile(), 'utf8')) as {
      entries: Record<string, string>;
    };
    writeEntries({
      ...withDraft.entries,
      'gmail.send_message': withDraft.entries['gmail.create_draft'] ?? '',
    });
    expect(await errorOf(await send([ALICE]))).toBe('no-policy');
    // The file deleted.
    rmSync(policyFile());
    expect(await errorOf(await send([ALICE]))).toBe('no-policy');
    expect(sends()).toBe(before);
  });

  it('refuses an older value the owner signed, put back after they turned the verb off', async () => {
    expect((await ownerSets('gmail.send_message', SEND_POLICY)).status).toBe(200);
    const saved = join(root, 'policies-while-on.json');
    copyFileSync(policyFile(), saved);
    expect((await ownerSets('gmail.send_message', { ...SEND_POLICY, enabled: false })).status).toBe(
      200,
    );
    copyFileSync(saved, policyFile());
    const before = sends();
    expect(await errorOf(await send([ALICE]))).toBe('no-policy');
    expect((await policies()).tampered).toContain('gmail.send_message');
    expect(sends()).toBe(before);
  });
});

describe('a call outside its policy is refused before the service', () => {
  it('refuses a recipient the policy does not name, and sends to one it does', async () => {
    expect((await ownerSets('gmail.send_message', SEND_POLICY)).status).toBe(200);
    const before = sends();
    const outside = await send([ALICE, ['carol', 'elsewhere.example'].join('@')]);
    expect(outside.status).toBe(403);
    expect(await errorOf(outside)).toBe('outside-policy');
    expect(sends()).toBe(before);
    // Control: a domain entry admits its addresses.
    expect((await send([BOB])).status).toBe(200);
    expect(sends()).toBe(before + 1);
  });

  it('refuses an agent with its own token once the policy names boards, and answers it again when none are', async () => {
    const before = sends();
    expect(
      (await ownerSets('gmail.send_message', { ...SEND_POLICY, boards: ['harborlight'] })).status,
    ).toBe(200);
    const res = await send([ALICE]);
    expect(res.status).toBe(403);
    expect(await errorOf(res)).toBe('outside-policy');
    expect(sends()).toBe(before);
    // Control: the same policy with no board list lets it send.
    expect((await ownerSets('gmail.send_message', SEND_POLICY)).status).toBe(200);
    expect((await send([ALICE])).status).toBe(200);
  });

  it('refuses a verb with no policy, a calendar not listed, and a read over its cap', async () => {
    const before = upstream.length;
    const noPolicy = await agentCall({
      verb: 'calendar.create_event',
      args: {
        calendarId: 'primary',
        summary: 'Harborlight review',
        start: '2026-12-10T10:00:00Z',
        end: '2026-12-10T11:00:00Z',
      },
    });
    expect(await errorOf(noPolicy)).toBe('no-policy');
    expect(
      (
        await ownerSets('calendar.list_events', {
          enabled: true,
          perHour: 10,
          calendars: ['team@harborlight.test'],
          maxResults: 10,
          maxDays: 7,
        })
      ).status,
    ).toBe(200);
    const list = (args: Record<string, unknown>) =>
      agentCall({
        verb: 'calendar.list_events',
        args: {
          calendarId: 'team@harborlight.test',
          timeMin: '2026-12-01T00:00:00Z',
          timeMax: '2026-12-03T00:00:00Z',
          ...args,
        },
      });
    expect(await errorOf(await list({ calendarId: 'primary' }))).toBe('outside-policy');
    expect(await errorOf(await list({ maxResults: 50 }))).toBe('outside-policy');
    expect(await errorOf(await list({ timeMax: '2026-12-30T00:00:00Z' }))).toBe('outside-policy');
    expect(upstream.length).toBe(before);
    // Control: inside every limit, the read goes out.
    expect((await list({})).status).toBe(200);
    expect(upstream.length).toBeGreaterThan(before);
  });

  it('refuses the call past the hourly cap, and an unknown verb', async () => {
    expect((await ownerSets('gmail.send_message', { ...SEND_POLICY, perHour: 1 })).status).toBe(
      200,
    );
    // The earlier cases' sends count against this hour, so one more is over.
    const res = await send([ALICE]);
    expect(res.status).toBe(429);
    expect(await errorOf(res)).toBe('too-many-calls');
    expect((await agentCall({ verb: 'stripe.refund', args: {} })).status).toBe(404);
  });
});

describe('no credential value reaches the agent or the log', () => {
  it('scrubs credentials the service echoed, in a result and in a failure', async () => {
    expect(
      (await ownerSets('gmail.search_threads', { enabled: true, perHour: 50, maxResults: 5 }))
        .status,
    ).toBe(200);
    expect((await ownerSets('gmail.send_message', { ...SEND_POLICY, perHour: 100 })).status).toBe(
      200,
    );
    const search = await agentCall({ verb: 'gmail.search_threads', args: { query: 'Riverbend' } });
    const sendRes = await send([ALICE]);
    failNext = true;
    const failed = await send([ALICE]);
    expect([search.status, sendRes.status, failed.status]).toEqual([200, 200, 502]);
    const answers = [await search.text(), await sendRes.text(), await failed.text()];
    const read = await (await req('/broker/policies', local())).text();
    // Control: the credentials really were in play, and Google echoed them.
    expect(upstream.some((u) => u.body.includes(CREDS['broker-google-refresh-token']))).toBe(true);
    expect(upstream.some((u) => u.auth === `Bearer ${ACCESS}`)).toBe(true);
    expect(answers[0]).toContain('[credential]');
    for (const text of [...answers, read, ...logLines]) {
      for (const secret of SECRETS) expect(text).not.toContain(secret);
    }
    expect(logLines).toContain(`[broker] ${AGENT} gmail.send_message: failed`);
  });
});
