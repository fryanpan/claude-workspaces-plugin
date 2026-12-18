/**
 * What keeps the shared sign-in service up under load: whom its limits count,
 * and what `/health` says and costs (`infra/signin-broker/src/broker.ts`).
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { createBroker } from '../../../infra/signin-broker/src/broker.ts';
import { callerKey } from '../../../infra/signin-broker/src/request.ts';
import {
  ALICE,
  type BrokerHarness,
  MASTER,
  RIVERBEND,
  SALTMARSH,
  authorizePath,
  brokerHarness,
  redemption,
} from './signin-broker-harness.ts';

let h: BrokerHarness;
beforeEach(() => {
  h = brokerHarness();
});
afterEach(() => h.sqlite.close());

/** A limiter that counts, and refuses whoever `full` names. */
function limiter(full: string[] = []) {
  const keys: string[] = [];
  const limit = async ({ key }: { key: string }) => {
    keys.push(key);
    return { success: !full.includes(key) };
  };
  return { keys, limit };
}
const SHARED = '198.51.100.7';

async function codeFor(host: string): Promise<string> {
  const { back } = await h.throughGoogle(authorizePath(host), { profile: ALICE });
  return new URL(back.headers.get('location') ?? '').searchParams.get('code') ?? '';
}

describe('the limits', () => {
  it('counts starts by network, and lets them on when the limiter fails', async () => {
    const full = limiter([`authorize:${SHARED}`]);
    h.env.START_LIMIT = full;
    const res = await h.get(authorizePath(RIVERBEND), { 'cf-connecting-ip': SHARED });
    expect(res.status).toBe(429);
    expect(full.keys).toEqual([`authorize:${SHARED}`]);
    h.env.START_LIMIT = { limit: () => Promise.reject(new Error('unavailable')) };
    expect((await h.get(authorizePath(RIVERBEND))).status).toBe(302);
  });

  it('a board still signs people in while its address is over the limit', async () => {
    const full = limiter([`refused:${SHARED}`]);
    h.env.TOKEN_LIMIT = full;
    const from = { 'cf-connecting-ip': SHARED };
    const bad = redemption(RIVERBEND, 'any', { client_secret: 'wrong' });
    expect((await h.redeem(bad, from)).status).toBe(429);
    expect((await h.get('/userinfo', { ...from, authorization: 'Bearer x' })).status).toBe(429);

    const res = await h.redeem(redemption(RIVERBEND, await codeFor(RIVERBEND)), from);
    expect(res.status).toBe(200);
    const { access_token } = (await res.json()) as { access_token: string };
    const who = await h.get('/userinfo', { ...from, authorization: `Bearer ${access_token}` });
    expect(await who.json()).toMatchObject({ sub: ALICE.sub });
    expect(full.keys).toEqual([`refused:${SHARED}`, `refused:${SHARED}`, `board:${RIVERBEND}`]);
  });

  it('counts a board by its own name, and a caller without its secret by address', async () => {
    const full = limiter([`board:${RIVERBEND}`]);
    h.env.TOKEN_LIMIT = full;
    const code = await codeFor(RIVERBEND);
    expect((await h.redeem(redemption(RIVERBEND, code))).status).toBe(429);
    expect((await h.redeem(redemption(SALTMARSH, await codeFor(SALTMARSH)))).status).toBe(200);
    full.keys.length = 0;
    await h.redeem(redemption(RIVERBEND, code, { client_secret: 'wrong' }));
    expect(full.keys).toEqual(['refused:unknown']);
    // Being slowed down spent nothing: the code still works afterwards.
    h.env.TOKEN_LIMIT = limiter();
    expect((await h.redeem(redemption(RIVERBEND, code))).status).toBe(200);
  });

  it('counts an IPv6 caller by its /64, however the address is written', () => {
    const key = (ip: string) => callerKey(new Headers({ 'cf-connecting-ip': ip }));
    expect(key('2001:db8:1:2::1')).toBe('2001:db8:1:2');
    expect(key('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1:2');
    expect(key('2001:db8::1')).toBe('2001:db8:0:0');
    expect(key('198.51.100.7')).toBe('198.51.100.7');
  });
});

describe('/health', () => {
  const ask = async () => (await h.get('/health')).status;
  const past = () => {
    h.clock.now += 5_000;
  };

  it('is a yes only with its tables and all three secrets, and keeps each answer five seconds', async () => {
    expect(await ask()).toBe(200);
    h.env.MASTER_KEY = '';
    h.clock.now += 4_999;
    expect(await ask()).toBe(200);
    h.clock.now += 1;
    expect(await ask()).toBe(503);
    h.env.MASTER_KEY = MASTER;
    expect(await ask()).toBe(503);
    past();
    expect(await ask()).toBe(200);
    // Too short to derive a board's secret from, so /token could not answer.
    h.env.MASTER_KEY = MASTER.slice(0, 42);
    past();
    expect(await ask()).toBe(503);
    h.env.MASTER_KEY = MASTER;
    h.sqlite.exec('DROP TABLE grants');
    past();
    expect(await ask()).toBe(503);
  });

  it('says no while the database reads but takes no writes, and yes once it does again', async () => {
    expect(await ask()).toBe(200);
    h.sqlite.exec('PRAGMA query_only = ON');
    h.clock.now += 60_000;
    expect(await ask()).toBe(503);
    past();
    expect(await ask()).toBe(503);
    h.sqlite.exec('PRAGMA query_only = OFF');
    past();
    expect(await ask()).toBe(200);
  });

  it('a flood of asks, from every copy of the Worker, is one write a minute', async () => {
    const written = () => (h.sqlite.query('SELECT total_changes() AS n').get() as { n: number }).n;
    const before = written();
    const flood = () =>
      Promise.all(
        Array.from({ length: 50 }, async () => {
          const copy = createBroker({ origin: h.origin(), now: () => h.clock.now, log: () => {} });
          return (await copy.fetch(new Request(`${h.origin()}/health`), h.env)).status;
        }),
      );
    expect(new Set(await flood())).toEqual(new Set([200]));
    h.clock.now += 59_999;
    await flood();
    expect(written() - before).toBe(1);
    h.clock.now += 1;
    await flood();
    expect(written() - before).toBe(2);
  });
});
