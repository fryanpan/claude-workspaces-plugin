/**
 * The shared sign-in service: one Worker at `signin.fryanpan.com`, the only
 * return address Google knows. A board's server signs in through it as an
 * OAuth client whose id is its own hostname (README.md beside this folder;
 * the board's half is `packages/server/src/auth/signin-broker-client.ts`).
 *
 *   GET  /authorize        a board sends a browser; it goes on to Google
 *   GET  /callback/google  Google sends it back; it goes home with a one-use code
 *   POST /token            the board's server redeems the code with its secret
 *   GET  /userinfo         and reads the profile, once
 *   GET  /health           asked by a board before it sends anyone here
 *
 * It keeps no account and no session, so Google is asked at every sign-in. A
 * request that does not name a known board and that board's own return address
 * gets a page here and is never redirected, so this is no open redirect.
 *
 * Nothing a request carried is logged: only the names in `BrokerEvent`.
 */
import {
  BROKER_PATHS,
  SIGNIN_BROKER_ORIGIN,
  isMasterKey,
} from '../../../packages/server/src/auth/signin-broker-client.ts';
import {
  GOOGLE_URLS,
  type GoogleFailure,
  type GoogleUrls,
  exchangeGoogleCode,
  googleAuthorizeUrl,
} from './google.ts';
import {
  bearerOf,
  callerKey,
  cookieOf,
  one,
  readAuthorize,
  readForm,
  readToken,
} from './request.ts';
import {
  ATTEMPT_TTL_MS,
  type Db,
  GRANT_TTL_MS,
  createStore,
  randomValue,
  sha256,
} from './store.ts';

/** Cloudflare's rate-limit binding. */
export interface RateLimit {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface BrokerEnv {
  DB: Db;
  START_LIMIT: RateLimit;
  TOKEN_LIMIT: RateLimit;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  MASTER_KEY: string;
}

/** Everything this service logs. A fixed name, never a value from a request. */
export type BrokerEvent =
  | GoogleFailure
  | 'started'
  | 'returned'
  | 'redeemed'
  | 'bad_authorize'
  | 'bad_callback'
  | 'google_sent_error'
  | 'bad_client'
  | 'bad_code'
  | 'bad_access_token'
  | 'rate_limited'
  | 'rate_limit_unavailable'
  | 'not_ready'
  | 'error';

/** Injected by tests; `worker.ts` uses the defaults. */
export interface BrokerDeps {
  origin?: string;
  google?: GoogleUrls;
  fetch?: (request: Request) => Promise<Response>;
  now?: () => number;
  log?: (event: BrokerEvent) => void;
}

const READY_FOR_MS = 5_000;

const COOKIE_PREFIX = '__Host-cw-signin-';
/** One cookie per attempt, so two tabs signing in do not undo each other. */
const cookieName = (state: string): string => `${COOKIE_PREFIX}${sha256(state).slice(0, 16)}`;
const cookieHeader = (name: string, value: string, maxAgeS: number): string =>
  `${name}=${value}; Max-Age=${maxAgeS}; Path=/; Secure; HttpOnly; SameSite=Lax`;

const PRIVATE = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };

export function createBroker(deps: BrokerDeps = {}) {
  const origin = deps.origin ?? SIGNIN_BROKER_ORIGIN;
  const google = deps.google ?? GOOGLE_URLS;
  const send = deps.fetch ?? ((request: Request) => fetch(request));
  const now = deps.now ?? Date.now;
  const log =
    deps.log ?? ((event: BrokerEvent) => console.log(JSON.stringify({ signin_broker: event })));
  /** A yes from `/health` is kept this long, so a flood of asks is few reads. */
  let readyUntil = 0;
  const returnAddress = `${origin}${BROKER_PATHS.callback}`;

  /**
   * Is this caller within the limit? A limiter that fails lets the request
   * on: the limit bounds load, and no check above relies on it.
   */
  const within = async (limiter: RateLimit, route: string, req: Request): Promise<boolean> => {
    try {
      const { success } = await limiter.limit({ key: `${route}:${callerKey(req.headers)}` });
      if (!success) log('rate_limited');
      return success;
    } catch {
      log('rate_limit_unavailable');
      return true;
    }
  };

  async function authorize(req: Request, url: URL, env: BrokerEnv): Promise<Response> {
    if (!(await within(env.START_LIMIT, 'authorize', req))) return page(429, TOO_MANY);
    const asked = readAuthorize(url.searchParams);
    if (!asked) {
      log('bad_authorize');
      return page(
        400,
        'This is not a sign-in link from a board. Go back to your board and sign in there.',
      );
    }
    const [state, cookie, googleVerifier, nonce] = [
      randomValue(),
      randomValue(),
      randomValue(),
      randomValue(),
    ];
    await createStore(env.DB, now).saveAttempt(state, cookie, { ...asked, googleVerifier, nonce });
    log('started');
    const to = googleAuthorizeUrl(google, {
      clientId: env.GOOGLE_CLIENT_ID,
      redirectUri: returnAddress,
      state,
      nonce,
      challenge: sha256(googleVerifier),
    });
    return redirect(to, cookieHeader(cookieName(state), cookie, ATTEMPT_TTL_MS / 1000));
  }

  async function callback(req: Request, url: URL, env: BrokerEnv): Promise<Response> {
    if (!(await within(env.START_LIMIT, 'callback', req))) return page(429, TOO_MANY);
    const state = one(url.searchParams, 'state');
    const cookie = state ? cookieOf(req.headers, cookieName(state)) : null;
    const store = createStore(env.DB, now);
    const attempt = state && cookie ? await store.takeAttempt(state, cookie) : null;
    if (!state || !attempt) {
      log('bad_callback');
      return page(
        400,
        'This sign-in took too long, was already used, or started in another browser. Go back to your board and sign in again.',
      );
    }
    const home = (answer: Record<string, string>): Response => {
      const to = new URL(attempt.redirectUri);
      for (const [k, v] of Object.entries(answer)) to.searchParams.set(k, v);
      to.searchParams.set('state', attempt.clientState);
      return redirect(to.href, cookieHeader(cookieName(state), '', 0));
    };
    const error = one(url.searchParams, 'error');
    const code = one(url.searchParams, 'code');
    if (error !== null || !code) {
      log('google_sent_error');
      return home({ error: error === 'access_denied' ? 'access_denied' : 'google_error' });
    }
    const exchanged = await exchangeGoogleCode(google, send, {
      clientId: env.GOOGLE_CLIENT_ID,
      clientSecret: env.GOOGLE_CLIENT_SECRET,
      redirectUri: returnAddress,
      code,
      verifier: attempt.googleVerifier,
      nonce: attempt.nonce,
      nowMs: now(),
    });
    if ('failure' in exchanged) {
      log(exchanged.failure);
      return home({ error: 'google_error' });
    }
    log('returned');
    return home({ code: await store.issueCode(attempt, exchanged.profile) });
  }

  async function token(req: Request, env: BrokerEnv): Promise<Response> {
    if (!(await within(env.TOKEN_LIMIT, 'token', req))) return json(429, { error: 'slow_down' });
    const form = await readForm(req);
    const asked = form ? readToken(form, env.MASTER_KEY) : { error: 'invalid_request' as const };
    if ('error' in asked) {
      log('bad_client');
      return json(asked.error === 'invalid_client' ? 401 : 400, { error: asked.error });
    }
    const store = createStore(env.DB, now);
    const grant = await store.takeCode(asked.code);
    if (
      !grant ||
      grant.host !== asked.host ||
      grant.redirectUri !== asked.redirectUri ||
      grant.challenge !== asked.challenge
    ) {
      log('bad_code');
      return json(400, { error: 'invalid_grant' });
    }
    log('redeemed');
    // No id_token: the board would read it instead of asking /userinfo.
    return json(200, {
      access_token: await store.issueToken(grant.profile),
      token_type: 'Bearer',
      expires_in: GRANT_TTL_MS / 1000,
      scope: 'openid email profile',
    });
  }

  async function userinfo(req: Request, env: BrokerEnv): Promise<Response> {
    if (!(await within(env.TOKEN_LIMIT, 'userinfo', req))) return json(429, { error: 'slow_down' });
    const bearer = bearerOf(req.headers);
    const profile = bearer ? await createStore(env.DB, now).takeToken(bearer) : null;
    if (!profile) {
      log('bad_access_token');
      return json(401, { error: 'invalid_token' });
    }
    return json(200, profile);
  }

  /** 200 only when a sign-in could really run: its secrets and its tables are there. */
  async function health(env: BrokerEnv): Promise<Response> {
    if (now() < readyUntil) return json(200, { ok: true });
    const set = Boolean(
      env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && isMasterKey(env.MASTER_KEY),
    );
    const ready =
      set &&
      (await createStore(env.DB, now)
        .ready()
        .catch(() => false));
    if (ready) readyUntil = now() + READY_FOR_MS;
    else log('not_ready');
    return json(ready ? 200 : 503, { ok: ready });
  }

  return {
    async fetch(req: Request, env: BrokerEnv): Promise<Response> {
      const url = new URL(req.url);
      const route = `${req.method} ${url.pathname}`;
      try {
        if (route === `GET ${BROKER_PATHS.authorize}`) return await authorize(req, url, env);
        if (route === `GET ${BROKER_PATHS.callback}`) return await callback(req, url, env);
        if (route === `POST ${BROKER_PATHS.token}`) return await token(req, env);
        if (route === `GET ${BROKER_PATHS.userinfo}`) return await userinfo(req, env);
        if (route === `GET ${BROKER_PATHS.health}`) return await health(env);
        return page(404, 'There is nothing here. Sign in from your board.');
      } catch {
        // The error is not logged: its message could quote a row or a request.
        log('error');
        return page(500, 'Sign-in failed. Go back to your board and try again.');
      }
    },

    /** The cron trigger: delete what expired unused. */
    async scheduled(_event: unknown, env: BrokerEnv): Promise<void> {
      await createStore(env.DB, now).sweep();
    },
  };
}

const TOO_MANY = 'Too many sign-ins from this network. Wait a minute, then try again.';

function redirect(location: string, cookie: string): Response {
  return new Response(null, {
    status: 302,
    headers: { ...PRIVATE, location, 'set-cookie': cookie },
  });
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...PRIVATE, 'content-type': 'application/json' },
  });
}

/** A page for a person. `text` is always one of this file's own sentences. */
function page(status: number, text: string): Response {
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in</title></head>
<body style="font-family: system-ui, sans-serif; display: grid; place-items: center; min-height: 90vh; padding: 0 1rem;">
<main style="text-align: center; max-width: 28rem;"><p>${text}</p></main></body></html>`;
  return new Response(html, {
    status,
    headers: {
      ...PRIVATE,
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy':
        "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      'x-content-type-options': 'nosniff',
    },
  });
}
