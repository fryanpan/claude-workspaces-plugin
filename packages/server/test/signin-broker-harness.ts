/**
 * The shared sign-in service (`infra/signin-broker`) with everything around
 * it faked: D1 over `bun:sqlite` with the real migrations, rate limits that
 * never trip unless told to, a clock the test moves, and a Google that
 * answers the code exchange in process. `serve` puts it on a loopback port
 * for a real board server to call.
 */
import { Database } from 'bun:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  type BrokerEnv,
  type BrokerEvent,
  type RateLimit,
  createBroker,
} from '../../../infra/signin-broker/src/broker.ts';
import { sha256 } from '../../../infra/signin-broker/src/store.ts';
import type { Db, Statement } from '../../../infra/signin-broker/src/store.ts';
import { brokerSecretFor } from '../src/auth/signin-broker-client.ts';
import { CookieJar, type GoogleProfile } from './google-stub.ts';

export const MASTER = 'fixture-master-key-for-tests-only-0123456789abcdef';
export const RIVERBEND = 'riverbend-workspaces.fryanpan.com';
export const SALTMARSH = 'saltmarsh-workspaces.fryanpan.com';
export const GOOGLE = {
  clientId: 'google-client-fixture',
  clientSecret: 'google-secret-fixture',
  authorize: 'https://google.harborlight.test/authorize',
  token: 'https://google.harborlight.test/token',
};
export const ALICE: GoogleProfile = {
  sub: 'g-alice',
  email: 'alice@harborlight.test',
  email_verified: true,
  name: 'Alice',
  hd: 'harborlight.test',
};
export const callbackOf = (host: string): string => `https://${host}/api/auth/callback/google`;

const MIGRATIONS = join(import.meta.dir, '../../../infra/signin-broker/migrations');

/** Enough of a D1 binding for the service, over an in-memory SQLite. */
export function fakeD1(): { db: Db; sqlite: Database } {
  const sqlite = new Database(':memory:');
  for (const f of readdirSync(MIGRATIONS).sort()) {
    sqlite.exec(readFileSync(join(MIGRATIONS, f), 'utf8'));
  }
  const statement = (sql: string, values: (string | number)[]): Statement => ({
    bind: (...next) => statement(sql, next),
    first: async <T>() => sqlite.query(sql).get(...values) as T | null,
    run: async () => sqlite.query(sql).run(...values),
  });
  return { sqlite, db: { prepare: (sql) => statement(sql, []) } };
}

/** An ID token as Google shapes it. Nothing checks its signature (`google.ts`). */
export const idToken = (claims: Record<string, unknown>): string =>
  ['{}', JSON.stringify(claims), 'signature']
    .map((part) => Buffer.from(part).toString('base64url'))
    .join('.');

export interface GoogleExchange {
  profile: GoogleProfile;
  /** Claims to change, or the whole answer Google's token endpoint gives. */
  claims?: Record<string, unknown>;
  answer?: () => Response;
}

const open: RateLimit = { limit: async () => ({ success: true }) };

export function brokerHarness() {
  const { db, sqlite } = fakeD1();
  const events: BrokerEvent[] = [];
  const exchanges: URLSearchParams[] = [];
  const codes = new Map<string, GoogleExchange>();
  /** Attempts as Google saw them, by the state it was sent. */
  const seen = new Map<string, { nonce: string; challenge: string }>();
  /** Boards' secret versions; a test raises one. */
  const versions: Record<string, number> = {};
  const clock = { now: 1_800_000_000_000 };
  let issued = 0;
  const env: BrokerEnv = {
    DB: db,
    START_LIMIT: open,
    TOKEN_LIMIT: open,
    GOOGLE_CLIENT_ID: GOOGLE.clientId,
    GOOGLE_CLIENT_SECRET: GOOGLE.clientSecret,
    MASTER_KEY: MASTER,
  };
  const origin = { value: 'https://signin.harborlight.test' };

  const googleToken = async (req: Request): Promise<Response> => {
    const form = new URLSearchParams(await req.text());
    exchanges.push(form);
    const [code = '', state = ''] = (form.get('code') ?? '').split('.');
    const due = codes.get(code);
    const attempt = seen.get(state);
    codes.delete(code);
    if (due?.answer) return due.answer();
    // What Google itself refuses: a spent code, or a verifier that is not its own.
    if (!due || attempt?.challenge !== sha256(form.get('code_verifier') ?? '')) {
      return Response.json({ error: 'invalid_grant' }, { status: 400 });
    }
    return Response.json({
      access_token: 'google-access-token-fixture',
      id_token: idToken({
        iss: 'https://accounts.google.com',
        aud: GOOGLE.clientId,
        azp: GOOGLE.clientId,
        exp: Math.floor(clock.now / 1000) + 3600,
        nonce: attempt.nonce,
        ...due.profile,
        ...due.claims,
      }),
    });
  };
  const make = () =>
    createBroker({
      origin: origin.value,
      google: { authorize: GOOGLE.authorize, token: GOOGLE.token },
      fetch: googleToken,
      now: () => clock.now,
      versions,
      log: (e) => events.push(e),
    });
  let broker = make();

  const get = (path: string, headers: Record<string, string> = {}) =>
    broker.fetch(new Request(`${origin.value}${path}`, { headers }), env);

  /** The browser's trip to Google and back, from a board's authorize URL. */
  const throughGoogle = async (
    authorizePath: string,
    exchange: GoogleExchange,
    jar = new CookieJar(),
  ): Promise<{ google: URL; back: Response }> => {
    const start = await get(authorizePath, { cookie: jar.header() });
    if (start.status !== 302) throw new Error(`authorize answered ${start.status}`);
    jar.take(start);
    const google = new URL(start.headers.get('location') ?? '');
    const back = await get(returnFrom(google, exchange), { cookie: jar.header() });
    jar.take(back);
    return { google, back };
  };

  /** The path Google sends a browser back on, with a code good for `exchange`. */
  const returnFrom = (google: URL, exchange: GoogleExchange): string => {
    const state = google.searchParams.get('state') ?? '';
    seen.set(state, {
      nonce: google.searchParams.get('nonce') ?? '',
      challenge: google.searchParams.get('code_challenge') ?? '',
    });
    const code = `google-code-${++issued}`;
    codes.set(code, exchange);
    return `/callback/google?${new URLSearchParams({ code: `${code}.${state}`, state })}`;
  };

  return {
    env,
    sqlite,
    events,
    exchanges,
    clock,
    versions,
    get,
    returnFrom,
    throughGoogle,
    origin: () => origin.value,
    redeem: (form: Record<string, string>, from: Record<string, string> = {}) =>
      broker.fetch(
        new Request(`${origin.value}/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', ...from },
          body: new URLSearchParams(form).toString(),
        }),
        env,
      ),
    sweep: () => broker.scheduled({}, env),
    /** Put it on a loopback port, as a board server reaches it. */
    serve(): () => Promise<void> {
      const server = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        fetch: (req) => broker.fetch(req, env),
      });
      origin.value = `http://127.0.0.1:${server.port}`;
      broker = make();
      return () => server.stop(true);
    },
  };
}

export type BrokerHarness = ReturnType<typeof brokerHarness>;

/** A board's own PKCE pair and state, and the authorize path they make. */
export const VERIFIER = 'board-verifier-fixture-0123456789-abcdefghijklmnop';
export function authorizePath(host: string, change: Record<string, string | null> = {}): string {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: host,
    redirect_uri: callbackOf(host),
    state: 'board-state-fixture',
    code_challenge: sha256(VERIFIER),
    code_challenge_method: 'S256',
    scope: 'openid email profile',
  });
  for (const [k, v] of Object.entries(change)) {
    if (v === null) params.delete(k);
    else params.set(k, v);
  }
  return `/authorize?${params}`;
}

/** What a board's server posts to redeem `code`. */
export const redemption = (host: string, code: string, change: Record<string, string> = {}) => ({
  grant_type: 'authorization_code',
  client_id: host,
  client_secret: brokerSecretFor(MASTER, host),
  redirect_uri: callbackOf(host),
  code,
  code_verifier: VERIFIER,
  ...change,
});
