/**
 * The shared sign-in service's attempt (`infra/signin-broker/src/attempt.ts`):
 * one trip to Google, held only in the browser's signed cookie. What each test
 * changes is the cookie or the database underneath; the rest of the service is
 * `signin-broker.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { attemptCookie, attemptSecrets } from '../../../infra/signin-broker/src/attempt.ts';
import { CookieJar } from './google-stub.ts';
import {
  ALICE,
  type BrokerHarness,
  MASTER,
  RIVERBEND,
  SALTMARSH,
  authorizePath,
  brokerHarness,
  callbackOf,
} from './signin-broker-harness.ts';

let h: BrokerHarness;
beforeEach(() => {
  h = brokerHarness();
});
afterEach(() => h.sqlite.close());

const grants = () => (h.sqlite.query('SELECT COUNT(*) AS n FROM grants').get() as { n: number }).n;
const written = () => (h.sqlite.query('SELECT total_changes() AS n').get() as { n: number }).n;

/** A started sign-in: its cookie, its state, and the way back from Google. */
async function started(host = RIVERBEND, change: Record<string, string> = {}) {
  const res = await h.get(authorizePath(host, change));
  const [cookie = ''] = (res.headers.getSetCookie()[0] ?? '').split(';');
  const google = new URL(res.headers.get('location') ?? '');
  const at = cookie.indexOf('=');
  return {
    cookie,
    name: cookie.slice(0, at),
    value: cookie.slice(at + 1),
    google,
    state: google.searchParams.get('state') ?? '',
    path: h.returnFrom(google, { profile: ALICE }),
  };
}
const homeOf = (res: Response) => new URL(res.headers.get('location') ?? '').searchParams;

describe('a sign-in attempt', () => {
  it('writes nothing until Google has answered for somebody', async () => {
    const before = written();
    for (let i = 0; i < 20; i++) {
      const a = await started();
      await h.get(`/callback/google?error=access_denied&state=${a.state}`, { cookie: a.cookie });
      await h.get(`/callback/google?code=junk&state=${a.state}`, { cookie: a.cookie });
      await h.get(a.path);
    }
    expect(written()).toBe(before);
    const real = await started();
    await h.get(real.path, { cookie: real.cookie });
    // CONTROL: the counter does move when a sign-in finishes.
    expect(written()).toBeGreaterThan(before);
  });

  it('gives one sign-in for one return, however often or fast it is replayed', async () => {
    const a = await started();
    const back = () => h.get(a.path, { cookie: a.cookie });
    const both = await Promise.all([back(), back()]);
    const again = await back();
    const homes = [...both, again].map(homeOf);
    expect(homes.filter((p) => p.has('code'))).toHaveLength(1);
    expect(homes.filter((p) => p.get('error') === 'google_error')).toHaveLength(2);
    expect(grants()).toBe(1);
  });

  it('refuses a changed cookie, whichever part changed', async () => {
    const a = await started();
    const [tag = '', body = '', mac = ''] = a.value.split('.');
    const parts = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as unknown[];
    const changed = parts.map((_, i) => {
      const copy = [...parts];
      copy[i] = i === 5 ? Number(parts[5]) + 60_000 : `${String(parts[i])}x`;
      return `${tag}.${Buffer.from(JSON.stringify(copy)).toString('base64url')}.${mac}`;
    });
    expect(changed).toHaveLength(6);
    const asked = {
      host: SALTMARSH,
      redirectUri: callbackOf(SALTMARSH),
      clientState: 's',
      challenge: 'A'.repeat(43),
    };
    const otherKey = attemptCookie(`${MASTER}x`, asked, a.state, h.clock.now);
    for (const value of [...changed, `${tag}.${body}`, `${tag}.${body}.`, otherKey, '']) {
      const res = await h.get(a.path, { cookie: `${a.name}=${value}` });
      expect(res.status, value).toBe(400);
      expect(res.headers.get('location')).toBeNull();
    }
    expect(h.exchanges).toHaveLength(0);
    expect((await h.get(a.path, { cookie: a.cookie })).status).toBe(302);
  });

  it('refuses an expired cookie', async () => {
    const a = await started();
    h.clock.now += 10 * 60_000 - 1;
    const live = await h.get(`/callback/google?error=access_denied&state=${a.state}`, {
      cookie: a.cookie,
    });
    expect(live.status).toBe(302);
    h.clock.now += 1;
    expect((await h.get(a.path, { cookie: a.cookie })).status).toBe(400);
    expect(h.exchanges).toHaveLength(0);
  });

  it('refuses another attempt’s cookie, under either name', async () => {
    const a = await started();
    const other = await started();
    for (const cookie of [other.cookie, `${a.name}=${other.value}`]) {
      expect((await h.get(a.path, { cookie })).status).toBe(400);
    }
    expect(h.exchanges).toHaveLength(0);
  });

  it('Google refuses one attempt’s code in another, whose verifier differs', async () => {
    const victim = await started();
    const own = await started();
    const code = new URL(`https://x${victim.path}`).searchParams.get('code') ?? '';
    const res = await h.get(`/callback/google?${new URLSearchParams({ code, state: own.state })}`, {
      cookie: own.cookie,
    });
    expect(homeOf(res).get('error')).toBe('google_error');
    expect(grants()).toBe(0);
  });

  it('holds neither the verifier nor the nonce in the cookie, and no two attempts share them', async () => {
    const a = await started();
    const b = await started();
    const body = Buffer.from(a.value.split('.')[1] ?? '', 'base64url').toString('utf8');
    const { verifier, nonce } = attemptSecrets(MASTER, a.state);
    await h.get(a.path, { cookie: a.cookie });
    // CONTROL: these are the values in use.
    expect(h.exchanges[0]?.get('code_verifier')).toBe(verifier);
    expect(a.google.searchParams.get('nonce')).toBe(nonce);
    for (const secret of [verifier, nonce]) {
      expect(body).not.toContain(secret);
      expect(a.value).not.toContain(secret);
    }
    const others = attemptSecrets(MASTER, b.state);
    expect(new Set([verifier, nonce, others.verifier, others.nonce]).size).toBe(4);
  });

  it('fits a browser’s 4096 bytes with the longest state a board may send', async () => {
    // A quote doubles when it is written down, so this is the worst case.
    const state = '"'.repeat(512);
    const a = await started(RIVERBEND, { state });
    expect(a.cookie.length).toBeLessThan(2_500);
    const back = await h.get(a.path, { cookie: a.cookie });
    expect(homeOf(back).get('state')).toBe(state);
  });

  it('a browser never holds more than five, so its cookie header stays small', async () => {
    const jar = new CookieJar();
    let most = 0;
    for (let i = 0; i < 20; i++) {
      jar.take(await h.get(authorizePath(RIVERBEND), { cookie: jar.header() }));
      const live = jar
        .header()
        .split('; ')
        .filter((c) => !c.endsWith('='));
      most = Math.max(most, live.length);
    }
    expect(most).toBeGreaterThan(1);
    expect(most).toBeLessThanOrEqual(5);
  });
});
