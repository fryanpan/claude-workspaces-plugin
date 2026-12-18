/**
 * The shared sign-in service's routes (`infra/signin-broker/src`), each rule
 * broken one at a time. The whole trip with a real board server is
 * `signin-broker-board.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { ONE_ADDRESS, isBoardHost } from '../../../infra/board-router-worker/board-host.ts';
import { MAC_HOST } from '../../../infra/project-machine/signin-callbacks.ts';
import { createBroker } from '../../../infra/signin-broker/src/broker.ts';
import { profileOf } from '../../../infra/signin-broker/src/google.ts';
import { callerKey } from '../../../infra/signin-broker/src/request.ts';
import { CookieJar } from './google-stub.ts';
import {
  ALICE,
  type BrokerHarness,
  GOOGLE,
  RIVERBEND,
  SALTMARSH,
  authorizePath,
  brokerHarness,
  callbackOf,
  idToken,
  redemption,
} from './signin-broker-harness.ts';

let h: BrokerHarness;
beforeEach(() => {
  h = brokerHarness();
});
afterEach(() => h.sqlite.close());

const rows = (table: string) =>
  (h.sqlite.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

/** Sign Alice in at `host` and return the code its browser carries home. */
async function codeFor(host: string): Promise<string> {
  const { back } = await h.throughGoogle(authorizePath(host), { profile: ALICE });
  const code = new URL(back.headers.get('location') ?? '').searchParams.get('code');
  if (!code) throw new Error('no code came back');
  return code;
}
async function tokenFor(host: string): Promise<string> {
  const res = await h.redeem(redemption(host, await codeFor(host)));
  return ((await res.json()) as { access_token: string }).access_token;
}

describe('which boards it serves', () => {
  it("the Mac's address and what the router calls a project, and nothing else", () => {
    expect(ONE_ADDRESS).toBe(MAC_HOST);
    expect(isBoardHost(MAC_HOST)).toBe(true);
    expect(isBoardHost(RIVERBEND)).toBe(true);
    for (const host of [
      'riverbend.fryanpan.com',
      'a.riverbend-workspaces.fryanpan.com',
      'riverbend-workspaces.fryanpan.com.saltmarsh.test',
      'RIVERBEND-workspaces.fryanpan.com',
      'riverbend-workspaces.fryanpan.com:8443',
      '-workspaces.fryanpan.com',
      'signin.fryanpan.com',
      '',
    ]) {
      expect(isBoardHost(host), host).toBe(false);
    }
  });
});

describe('/authorize', () => {
  it('sends the browser to Google with its own state, nonce and PKCE, and the account picker', async () => {
    const res = await h.get(authorizePath(RIVERBEND));
    expect(res.status).toBe(302);
    const to = new URL(res.headers.get('location') ?? '');
    expect(`${to.origin}${to.pathname}`).toBe(GOOGLE.authorize);
    expect(to.searchParams.get('client_id')).toBe(GOOGLE.clientId);
    expect(to.searchParams.get('redirect_uri')).toBe(`${h.origin()}/callback/google`);
    expect(to.searchParams.get('prompt')).toBe('select_account');
    expect(to.searchParams.get('code_challenge_method')).toBe('S256');
    const board = new URL(`https://x${authorizePath(RIVERBEND)}`).searchParams;
    for (const own of ['state', 'nonce', 'code_challenge']) {
      expect(to.searchParams.get(own)).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(to.searchParams.get(own)).not.toBe(board.get(own));
    }
    const [cookie = ''] = res.headers.getSetCookie();
    expect(cookie).toMatch(/^__Host-/);
    for (const attribute of ['Secure', 'HttpOnly', 'SameSite=Lax', 'Path=/']) {
      expect(cookie).toContain(`; ${attribute}`);
    }
    expect(cookie).not.toContain('Domain');
  });

  it('asks for the account picker even when the board asks for no prompt', async () => {
    const res = await h.get(authorizePath(RIVERBEND, { prompt: 'none' }));
    const to = new URL(res.headers.get('location') ?? '');
    expect(to.searchParams.getAll('prompt')).toEqual(['select_account']);
  });

  it('never redirects a request that is not a known board naming its own return address', async () => {
    const bad: Record<string, string | null>[] = [
      { client_id: 'riverbend.saltmarsh.test' },
      { client_id: null },
      { redirect_uri: 'https://saltmarsh.test/api/auth/callback/google' },
      { redirect_uri: callbackOf(SALTMARSH) },
      { redirect_uri: `${callbackOf(RIVERBEND)}/` },
      { redirect_uri: `${callbackOf(RIVERBEND)}?next=/` },
      { redirect_uri: callbackOf(RIVERBEND).replace('https:', 'http:') },
      { redirect_uri: `https://alice@${RIVERBEND}/api/auth/callback/google` },
      { response_type: 'token' },
      { code_challenge_method: 'plain' },
      { code_challenge: null },
      { code_challenge: 'short' },
      { state: null },
      { state: 'two words' },
    ];
    for (const change of bad) {
      const res = await h.get(authorizePath(RIVERBEND, change));
      expect(res.status, JSON.stringify(change)).toBe(400);
      expect(res.headers.get('location')).toBeNull();
      expect(res.headers.getSetCookie()).toEqual([]);
    }
    const twice = `${authorizePath(RIVERBEND)}&redirect_uri=https%3A%2F%2Fsaltmarsh.test%2F`;
    expect((await h.get(twice)).status).toBe(400);
    expect(rows('attempts')).toBe(0);
  });
});

describe('/callback/google', () => {
  it("goes home with a code, the board's own state, and no profile in the address", async () => {
    const { back } = await h.throughGoogle(authorizePath(RIVERBEND), { profile: ALICE });
    expect(back.status).toBe(302);
    const to = new URL(back.headers.get('location') ?? '');
    expect(`${to.origin}${to.pathname}`).toBe(callbackOf(RIVERBEND));
    expect([...to.searchParams.keys()].sort()).toEqual(['code', 'state']);
    expect(to.searchParams.get('state')).toBe('board-state-fixture');
    expect(back.headers.getSetCookie()[0]).toContain('Max-Age=0');
  });

  it('takes a return once, and only from the browser that left', async () => {
    const jar = new CookieJar();
    const start = await h.get(authorizePath(RIVERBEND));
    jar.take(start);
    const path = h.returnFrom(new URL(start.headers.get('location') ?? ''), { profile: ALICE });

    const other = new CookieJar();
    other.take(await h.get(authorizePath(RIVERBEND)));
    expect((await h.get(path)).status).toBe(400);
    expect((await h.get(path, { cookie: other.header() })).status).toBe(400);

    // The wrong browsers spent nothing: the right one still gets in, once.
    expect((await h.get(path, { cookie: jar.header() })).status).toBe(302);
    expect((await h.get(path, { cookie: jar.header() })).status).toBe(400);
    expect(h.exchanges).toHaveLength(1);
  });

  it('two tabs signing in at once both finish', async () => {
    const jar = new CookieJar();
    const starts = [await h.get(authorizePath(RIVERBEND)), await h.get(authorizePath(SALTMARSH))];
    for (const s of starts) jar.take(s);
    for (const s of starts) {
      const path = h.returnFrom(new URL(s.headers.get('location') ?? ''), { profile: ALICE });
      const back = await h.get(path, { cookie: jar.header() });
      expect(back.headers.get('location')).toContain('code=');
    }
  });

  it('refuses an attempt older than ten minutes', async () => {
    const jar = new CookieJar();
    const start = await h.get(authorizePath(RIVERBEND));
    jar.take(start);
    const path = h.returnFrom(new URL(start.headers.get('location') ?? ''), { profile: ALICE });
    h.clock.now += 10 * 60_000;
    expect((await h.get(path, { cookie: jar.header() })).status).toBe(400);
  });

  it('takes nothing from an ID token that is not this attempt’s, from Google, for this client', async () => {
    const past = Math.floor(h.clock.now / 1000) - 3600;
    for (const claims of [
      { iss: 'https://saltmarsh.test' },
      { aud: 'another-client' },
      { aud: [GOOGLE.clientId, 'another-client'] },
      { azp: 'another-client' },
      { exp: past },
      { exp: undefined },
      { nonce: 'another-attempt' },
      { nonce: undefined },
      { sub: '' },
      { email: undefined },
    ]) {
      const { back } = await h.throughGoogle(authorizePath(RIVERBEND), { profile: ALICE, claims });
      const to = new URL(back.headers.get('location') ?? '');
      expect(to.searchParams.get('error'), JSON.stringify(claims)).toBe('google_error');
      expect(to.searchParams.get('code')).toBeNull();
    }
    expect(rows('grants')).toBe(0);
  });

  it('reads no profile from something that is not a token', () => {
    const expect_ = { clientId: GOOGLE.clientId, nonce: 'n', nowMs: h.clock.now };
    for (const text of ['', 'a.b', 'a.b.c', idToken([] as never)]) {
      expect(profileOf(text, expect_)).toBeNull();
    }
  });

  it('goes home with an error when Google refuses, answers nonsense, or the person cancels', async () => {
    for (const answer of [
      () => new Response('no', { status: 400 }),
      () => new Response('not json'),
      () => Response.json(null),
      () => Response.json({ access_token: 'no id token' }),
    ]) {
      const { back } = await h.throughGoogle(authorizePath(RIVERBEND), { profile: ALICE, answer });
      expect(new URL(back.headers.get('location') ?? '').searchParams.get('error')).toBe(
        'google_error',
      );
    }
    const jar = new CookieJar();
    const start = await h.get(authorizePath(RIVERBEND));
    jar.take(start);
    const state = new URL(start.headers.get('location') ?? '').searchParams.get('state') ?? '';
    const back = await h.get(`/callback/google?error=access_denied&state=${state}`, {
      cookie: jar.header(),
    });
    const to = new URL(back.headers.get('location') ?? '');
    expect(to.searchParams.get('error')).toBe('access_denied');
    expect(to.searchParams.get('state')).toBe('board-state-fixture');
  });
});

describe('/token and /userinfo', () => {
  it('trades a code for the profile, and returns no ID token', async () => {
    const res = await h.redeem(redemption(RIVERBEND, await codeFor(RIVERBEND)));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.token_type).toBe('Bearer');
    expect(body).not.toHaveProperty('id_token');
    const who = await h.get('/userinfo', { authorization: `Bearer ${body.access_token}` });
    expect(await who.json()).toEqual({ ...ALICE });
  });

  it('a code works once, even when it is shown twice at the same moment', async () => {
    const form = redemption(RIVERBEND, await codeFor(RIVERBEND));
    const both = await Promise.all([h.redeem(form), h.redeem(form)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 400]);
    expect((await h.redeem(form)).status).toBe(400);
  });

  it('an access token works once, for 60 seconds', async () => {
    const used = { authorization: `Bearer ${await tokenFor(RIVERBEND)}` };
    expect((await h.get('/userinfo', used)).status).toBe(200);
    expect((await h.get('/userinfo', used)).status).toBe(401);
    const late = { authorization: `Bearer ${await tokenFor(RIVERBEND)}` };
    h.clock.now += 60_000;
    expect((await h.get('/userinfo', late)).status).toBe(401);
    expect((await h.get('/userinfo')).status).toBe(401);
  });

  it('a code dies after 60 seconds', async () => {
    const form = redemption(RIVERBEND, await codeFor(RIVERBEND));
    h.clock.now += 60_000;
    expect((await h.redeem(form)).status).toBe(400);
  });

  it('a code is good only for its board, its return address and its verifier, and one wrong try ends it', async () => {
    const stolenBy = (code: string) => redemption(SALTMARSH, code);
    const wrongAddress = (code: string) =>
      redemption(RIVERBEND, code, { redirect_uri: callbackOf(SALTMARSH) });
    const wrongVerifier = (code: string) =>
      redemption(RIVERBEND, code, { code_verifier: 'x'.repeat(43) });
    for (const wrong of [stolenBy, wrongAddress, wrongVerifier]) {
      const code = await codeFor(RIVERBEND);
      const res = await h.redeem(wrong(code));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'invalid_grant' });
      expect((await h.redeem(redemption(RIVERBEND, code))).status).toBe(400);
    }
  });

  it('a caller without the board’s own secret spends nothing', async () => {
    const code = await codeFor(RIVERBEND);
    const good = redemption(RIVERBEND, code);
    for (const change of [
      { client_secret: '' },
      { client_secret: redemption(SALTMARSH, code).client_secret },
      { client_id: 'saltmarsh.test' },
    ]) {
      const res = await h.redeem({ ...good, ...change });
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: 'invalid_client' });
    }
    expect((await h.redeem(good)).status).toBe(200);
  });

  it('refuses a body that is not a small form', async () => {
    const good = redemption(RIVERBEND, await codeFor(RIVERBEND));
    expect((await h.redeem({ ...good, extra: 'x'.repeat(9000) })).status).toBe(400);
    expect((await h.redeem({ ...good, grant_type: 'refresh_token' })).status).toBe(400);
    expect((await h.redeem(good)).status).toBe(200);
  });
});

describe('what it keeps, and what it says', () => {
  it('stores codes, tokens, states and cookies only as hashes', async () => {
    const jar = new CookieJar();
    const start = await h.get(authorizePath(RIVERBEND));
    jar.take(start);
    const state = new URL(start.headers.get('location') ?? '').searchParams.get('state') ?? '';
    const code = await codeFor(RIVERBEND);
    const token = await tokenFor(SALTMARSH);
    const stored = JSON.stringify(
      ['attempts', 'grants', 'access_tokens'].map((t) =>
        h.sqlite.query(`SELECT * FROM ${t}`).all(),
      ),
    );
    for (const value of [state, ...jar.cookies.values(), code, token]) {
      expect(value.length).toBeGreaterThan(40);
      expect(stored).not.toContain(value);
    }
  });

  it('the sweep deletes what expired and leaves what did not', async () => {
    await h.get(authorizePath(RIVERBEND));
    await codeFor(RIVERBEND);
    await tokenFor(RIVERBEND);
    h.clock.now += 60_000;
    await h.sweep();
    expect([rows('attempts'), rows('grants'), rows('access_tokens')]).toEqual([1, 0, 0]);
    h.clock.now += 9 * 60_000;
    await h.sweep();
    expect(rows('attempts')).toBe(0);
  });

  it('logs fixed names: no code, token, secret, host, email or name', async () => {
    const lines: string[] = [];
    const log = spyOn(console, 'log').mockImplementation((...a) => void lines.push(a.join(' ')));
    try {
      const real = createBroker({ origin: h.origin() });
      await real.fetch(new Request(`${h.origin()}${authorizePath(RIVERBEND)}`), h.env);
      await real.fetch(new Request(`${h.origin()}/callback/google?code=c&state=s`), h.env);
      await real.fetch(
        new Request(`${h.origin()}${authorizePath(RIVERBEND, { state: ALICE.email })}`),
        {
          ...h.env,
          DB: {
            prepare: () => {
              throw new Error(ALICE.email);
            },
          },
        },
      );
    } finally {
      log.mockRestore();
    }
    expect(lines.map((l) => JSON.parse(l))).toEqual([
      { signin_broker: 'started' },
      { signin_broker: 'bad_callback' },
      { signin_broker: 'error' },
    ]);
  });

  it('limits starts and redemptions by network, and lets them on when the limiter fails', async () => {
    const keys: string[] = [];
    h.env.START_LIMIT = {
      limit: async ({ key }) => {
        keys.push(key);
        return { success: false };
      },
    };
    const res = await h.get(authorizePath(RIVERBEND), { 'cf-connecting-ip': '198.51.100.7' });
    expect(res.status).toBe(429);
    expect(keys).toEqual(['authorize:198.51.100.7']);
    expect(rows('attempts')).toBe(0);
    h.env.TOKEN_LIMIT = { limit: async () => ({ success: false }) };
    expect((await h.redeem(redemption(RIVERBEND, 'any'))).status).toBe(429);
    h.env.START_LIMIT = { limit: () => Promise.reject(new Error('unavailable')) };
    expect((await h.get(authorizePath(RIVERBEND))).status).toBe(302);
  });

  it('counts an IPv6 caller by its /64, however the address is written', () => {
    const key = (ip: string) => callerKey(new Headers({ 'cf-connecting-ip': ip }));
    expect(key('2001:db8:1:2::1')).toBe('2001:db8:1:2');
    expect(key('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1:2');
    expect(key('2001:db8::1')).toBe('2001:db8:0:0');
    expect(key('198.51.100.7')).toBe('198.51.100.7');
  });

  it('is healthy only with its tables and all three secrets', async () => {
    expect((await h.get('/health')).status).toBe(200);
    h.env.MASTER_KEY = '';
    // A yes is kept for five seconds, so a flood of asks is few reads. A no is not.
    h.clock.now += 4_999;
    expect((await h.get('/health')).status).toBe(200);
    h.clock.now += 1;
    expect((await h.get('/health')).status).toBe(503);
    // Too short to derive a board's secret from, so /token could not answer.
    const key = 'fixture-master-key-Saltmarsh-0123456789abcdefghij';
    h.env.MASTER_KEY = key.slice(0, 42);
    expect((await h.get('/health')).status).toBe(503);
    h.env.MASTER_KEY = key;
    h.sqlite.exec('DROP TABLE grants');
    expect((await h.get('/health')).status).toBe(503);
  });

  it('answers nothing else', async () => {
    for (const path of ['/', '/token', '/callback', '/api/auth/session']) {
      const res = await h.get(path);
      expect(res.status, path).toBe(404);
      expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
    }
  });
});
