/**
 * `@claude-workspaces/app-kit/access`: who a request is, when a Worker sits
 * behind a Cloudflare Access application.
 *
 * Access signs every request it lets through with a JWT in the
 * `Cf-Access-Jwt-Assertion` header (and the `CF_Authorization` cookie). The
 * Worker must still check it, because a request can reach the Worker by
 * another route (a `workers.dev` address, a second hostname, a direct call
 * from another Worker). `accessPrincipal` verifies the token's RS256
 * signature against the team's published keys, its audience (the Access
 * application's AUD tag), its issuer (the team domain) and its time window,
 * and returns the person as a collab `Principal`, or `null`. It fails
 * closed: any doubt is `null`.
 *
 * Web Crypto only, no Node APIs, so it runs in a Worker, in Bun and in Node.
 * The keys are fetched once per team and kept for `certsTtlMs`; a token
 * signed with a key not in the cached set fetches them again, once, so a key
 * rotation does not lock everyone out until the cache expires. Requests that
 * arrive together share one fetch, and a fetch that fails keeps the keys
 * already held, so an outage of the certs endpoint does not sign everyone
 * out when the cache expires.
 */
import type { Principal } from '../collab/index.ts';

/** A person Access vouched for. `id` is `access:<sub>`. */
export interface AccessPrincipal extends Principal {
  name: string;
  email: string;
  /** When the token expires, seconds since the epoch. A socket opened with
   *  it should close by then, so a person removed from the Access policy
   *  does not stay connected on an old token. */
  expiresAt: number;
}

/** A display name from an email address: the first word of the part before
 *  the `@`, capitalised ("alice.harbor@…" is "Alice"). The rest of the address is
 *  never shown to others. */
export function nameFromEmail(email: string): string {
  const word = (email.split('@')[0] ?? '').split(/[._+-]+/)[0]?.replace(/[0-9]+$/, '') ?? '';
  return word ? word[0]?.toUpperCase() + word.slice(1).toLowerCase() : 'Someone';
}

/** One key from the team's `/cdn-cgi/access/certs`. */
export interface AccessJwk {
  kid: string;
  kty: string;
  alg?: string;
  n?: string;
  e?: string;
}

export interface AccessOptions {
  /** The Zero Trust team domain, `<team>.cloudflareaccess.com`, with or
   *  without `https://`. */
  teamDomain: string;
  /** The Access application's Application Audience (AUD) tag. */
  aud: string;
  /** Fetch the team's keys. Defaults to a GET of
   *  `https://<teamDomain>/cdn-cgi/access/certs`. */
  fetchCerts?: (url: string) => Promise<{ keys: AccessJwk[] }>;
  /** Seconds since the epoch. */
  now?: () => number;
  /** How long fetched keys are trusted. Default one hour. */
  certsTtlMs?: number;
  /** Clock skew allowed on `exp` and `nbf`, in seconds. Default 60. */
  leewaySec?: number;
  /** The name others see. Default: the token's `name` claim, else
   *  `nameFromEmail`, so a whole address is never broadcast. */
  nameOf?: (claims: { email: string; name?: string }) => string;
}

/** The header Access puts on every request it forwards. */
export const ACCESS_JWT_HEADER = 'Cf-Access-Jwt-Assertion';
/** The cookie Access sets on the browser after sign-in. */
export const ACCESS_COOKIE = 'CF_Authorization';

interface CachedKeys {
  keys: Map<string, CryptoKey>;
  fetchedAt: number;
}

const cache = new Map<string, CachedKeys>();
/** The fetch in flight per team, which concurrent requests share. */
const pending = new Map<string, Promise<CachedKeys | null>>();
/** When a team's last fetch failed. */
const failedAt = new Map<string, number>();
/** The least time between two fetches of a team's keys that were not
 *  forced by the cache expiring. */
const RETRY_MS = 30_000;

/** Forget every cached key set. For tests. */
export function clearAccessKeyCache(): void {
  cache.clear();
  pending.clear();
  failedAt.clear();
}

/** `team.cloudflareaccess.com` from any of the forms a config might hold. */
export function normalizeTeamDomain(teamDomain: string): string {
  return teamDomain
    .trim()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '');
}

const textDecoder = new TextDecoder();

function base64UrlBytes(part: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*$/.test(part)) return null;
  const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  try {
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function jsonPart(part: string): Record<string, unknown> | null {
  const bytes = base64UrlBytes(part);
  if (!bytes) return null;
  try {
    const v = JSON.parse(textDecoder.decode(bytes)) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The token on a request: the header Access adds, else its cookie. */
export function accessToken(req: Request): string | null {
  const header = req.headers.get(ACCESS_JWT_HEADER);
  if (header) return header.trim();
  const cookie = req.headers.get('Cookie') ?? '';
  for (const pair of cookie.split(';')) {
    const eq = pair.indexOf('=');
    if (eq > 0 && pair.slice(0, eq).trim() === ACCESS_COOKIE) return pair.slice(eq + 1).trim();
  }
  return null;
}

const defaultFetchCerts = async (url: string): Promise<{ keys: AccessJwk[] }> => {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`access certs: HTTP ${res.status}`);
  return (await res.json()) as { keys: AccessJwk[] };
};

async function importKeys(jwks: { keys: AccessJwk[] }): Promise<Map<string, CryptoKey>> {
  const keys = new Map<string, CryptoKey>();
  for (const jwk of Array.isArray(jwks?.keys) ? jwks.keys : []) {
    if (jwk?.kty !== 'RSA' || typeof jwk.kid !== 'string' || !jwk.n || !jwk.e) continue;
    try {
      const key = await crypto.subtle.importKey(
        'jwk',
        { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['verify'],
      );
      keys.set(jwk.kid, key);
    } catch {
      // A key this runtime cannot read is a key no token can use.
    }
  }
  return keys;
}

/** Fetch the team's keys, one fetch at a time per team: requests that
 *  arrive while a fetch is out wait for that one. Resolves to the new set,
 *  or `null` if the fetch failed or published no key this runtime reads;
 *  a failure leaves the cached set as it was. */
function refreshKeys(team: string, opts: AccessOptions, nowMs: number): Promise<CachedKeys | null> {
  const out = pending.get(team);
  if (out) return out;
  const fetchCerts = opts.fetchCerts ?? defaultFetchCerts;
  const p = (async (): Promise<CachedKeys | null> => {
    try {
      const keys = await importKeys(await fetchCerts(`https://${team}/cdn-cgi/access/certs`));
      if (keys.size === 0) throw new Error('access certs: no usable key');
      const entry = { keys, fetchedAt: nowMs };
      cache.set(team, entry);
      failedAt.delete(team);
      return entry;
    } catch {
      failedAt.set(team, nowMs);
      return null;
    }
  })();
  pending.set(team, p);
  void p.finally(() => {
    if (pending.get(team) === p) pending.delete(team);
  });
  return p;
}

async function keyFor(
  team: string,
  kid: string,
  opts: AccessOptions,
  nowMs: number,
): Promise<CryptoKey | null> {
  const ttl = opts.certsTtlMs ?? 3_600_000;
  const cached = cache.get(team);
  const fresh = !!cached && nowMs - cached.fetchedAt < ttl;
  if (fresh) {
    const hit = cached.keys.get(kid);
    if (hit) return hit;
    // Unknown kid on a fresh set: fetch once more, in case the keys
    // rotated, but not more than once every 30s, so junk tokens cannot
    // drive a fetch per request.
    if (nowMs - cached.fetchedAt < RETRY_MS) return null;
  }
  // A fetch that failed in the last 30s is not retried yet; the stale set
  // stands in, so an outage of the certs endpoint neither locks everyone
  // out nor sends every request to it.
  const failed = failedAt.get(team);
  const got =
    failed !== undefined && nowMs - failed < RETRY_MS ? null : await refreshKeys(team, opts, nowMs);
  return (got ?? cached)?.keys.get(kid) ?? null;
}

/**
 * Verify the Access token on `req` and return the person, or `null` if the
 * request carries no token, or one that is not for this application, not
 * from this team, expired, not yet valid, or not signed by the team's keys.
 */
export async function accessPrincipal(
  req: Request,
  opts: AccessOptions,
): Promise<AccessPrincipal | null> {
  const token = accessToken(req);
  if (!token || !opts.aud) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [h, p, s] = parts as [string, string, string];
  const header = jsonPart(h);
  const payload = jsonPart(p);
  const sig = base64UrlBytes(s);
  if (!header || !payload || !sig) return null;
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') return null;

  const team = normalizeTeamDomain(opts.teamDomain);
  if (!team) return null;
  const nowSec = opts.now ? opts.now() : Math.floor(Date.now() / 1000);
  const leeway = opts.leewaySec ?? 60;

  const aud = payload.aud;
  const auds = Array.isArray(aud) ? aud : [aud];
  if (!auds.includes(opts.aud)) return null;
  if (payload.iss !== `https://${team}`) return null;
  if (typeof payload.exp !== 'number' || payload.exp + leeway < nowSec) return null;
  if (typeof payload.nbf === 'number' && payload.nbf - leeway > nowSec) return null;
  const sub = payload.sub;
  const email = payload.email;
  if (typeof sub !== 'string' || sub === '' || typeof email !== 'string' || email === '') {
    return null;
  }

  const key = await keyFor(team, header.kid, opts, nowSec * 1000);
  if (!key) return null;
  const signed = new TextEncoder().encode(`${h}.${p}`);
  let ok = false;
  try {
    ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, sig, signed);
  } catch {
    ok = false;
  }
  if (!ok) return null;
  const claimed = typeof payload.name === 'string' && payload.name ? payload.name : undefined;
  const name = opts.nameOf
    ? opts.nameOf({ email, ...(claimed ? { name: claimed } : {}) })
    : (claimed ?? nameFromEmail(email));
  return { id: `access:${sub}`, name, email, expiresAt: payload.exp };
}

/** The slice of a Hono context `accessMiddleware` uses. */
export interface AccessContext {
  req: { raw: Request };
  set(key: 'principal', value: AccessPrincipal): void;
}

/**
 * A Hono middleware: a request without a valid Access token gets a 403 and
 * goes no further; otherwise the person is on `c.get('principal')`.
 */
export function accessMiddleware<C extends AccessContext = AccessContext>(
  opts: AccessOptions | ((c: C) => AccessOptions),
): (c: C, next: () => Promise<void>) => Promise<Response | undefined> {
  return async (c, next) => {
    // A function reads the options per request, from a Worker's `c.env`.
    const who = await accessPrincipal(c.req.raw, typeof opts === 'function' ? opts(c) : opts);
    if (!who) return new Response('forbidden', { status: 403 });
    c.set('principal', who);
    await next();
    return undefined;
  };
}
