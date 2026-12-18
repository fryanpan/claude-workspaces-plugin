/**
 * The Cloudflare Access check, against tokens signed here with a fixture
 * key: a good token is the person; no token, a token for another
 * application or team, an expired one, a tampered one and one signed by an
 * unknown key are all nobody. A rotated key is fetched once, and a flood of
 * unknown keys does not fetch per request. Requests that arrive together
 * share one fetch, and a failed fetch keeps the keys already held.
 */
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type AccessJwk,
  type AccessOptions,
  accessMiddleware,
  accessPrincipal,
  clearAccessKeyCache,
  nameFromEmail,
  normalizeTeamDomain,
} from '../src/access/index.ts';

const TEAM = 'harborlight.cloudflareaccess.com';
const AUD = 'aud-riverbend-0001';
const NOW = 1_800_000_000;

interface Signer {
  kid: string;
  jwk: AccessJwk;
  sign(payload: Record<string, unknown>, header?: Record<string, unknown>): Promise<string>;
}

const b64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
const enc = (v: unknown): string => b64url(new TextEncoder().encode(JSON.stringify(v)));

async function signer(kid: string): Promise<Signer> {
  const pair = (await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  const pub = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as JsonWebKey;
  return {
    kid,
    jwk: { kid, kty: 'RSA', alg: 'RS256', n: pub.n as string, e: pub.e as string },
    async sign(payload, header = {}) {
      const head = enc({ alg: 'RS256', kid, typ: 'JWT', ...header });
      const body = enc(payload);
      const sig = await crypto.subtle.sign(
        'RSASSA-PKCS1-v1_5',
        pair.privateKey,
        new TextEncoder().encode(`${head}.${body}`),
      );
      return `${head}.${body}.${b64url(new Uint8Array(sig))}`;
    },
  };
}

let key: Signer;
let rotated: Signer;
let published: AccessJwk[];
let fetches: number;

const claims = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  aud: [AUD],
  iss: `https://${TEAM}`,
  sub: 'user-0001',
  email: 'alice@harborlight.example',
  exp: NOW + 600,
  iat: NOW - 10,
  nbf: NOW - 10,
  ...over,
});

const opts = (over: Partial<AccessOptions> = {}): AccessOptions => ({
  teamDomain: `https://${TEAM}/`,
  aud: AUD,
  now: () => NOW,
  fetchCerts: async (url) => {
    expect(url).toBe(`https://${TEAM}/cdn-cgi/access/certs`);
    fetches++;
    return { keys: published };
  },
  ...over,
});

const req = (token?: string, cookie = false): Request =>
  new Request('https://map.harborlight.example/', {
    headers: token
      ? cookie
        ? { Cookie: `other=1; CF_Authorization=${token}` }
        : { 'Cf-Access-Jwt-Assertion': token }
      : {},
  });

beforeAll(async () => {
  key = await signer('k1');
  rotated = await signer('k2');
});

beforeEach(() => {
  clearAccessKeyCache();
  published = [key.jwk];
  fetches = 0;
});

describe('accessPrincipal', () => {
  it('returns the person a good token names, from the header or the cookie', async () => {
    const token = await key.sign(claims());
    expect(await accessPrincipal(req(token), opts())).toEqual({
      id: 'access:user-0001',
      name: 'Alice',
      email: 'alice@harborlight.example',
      expiresAt: NOW + 600,
    });
    expect((await accessPrincipal(req(token, true), opts()))?.id).toBe('access:user-0001');
    expect(fetches).toBe(1);
  });

  it('never shows others a whole email address: a name claim, else a first name', async () => {
    const named = await key.sign(claims({ name: 'Alice Harbor' }));
    expect((await accessPrincipal(req(named), opts()))?.name).toBe('Alice Harbor');
    const dotted = await key.sign(claims({ email: 'alice.harbor@harborlight.example' }));
    expect((await accessPrincipal(req(dotted), opts()))?.name).toBe('Alice');
    const handle = await key.sign(claims({ email: 'BOB1987@harborlight.example' }));
    expect((await accessPrincipal(req(handle), opts()))?.name).toBe('Bob');
    expect(nameFromEmail('1987@harborlight.example')).toBe('Someone');
    const custom = await accessPrincipal(req(dotted), opts({ nameOf: () => 'A.' }));
    expect(custom?.name).toBe('A.');
  });

  it('refuses a request with no token, or not a token', async () => {
    expect(await accessPrincipal(req(), opts())).toBeNull();
    expect(await accessPrincipal(req('not.a.jwt'), opts())).toBeNull();
  });

  it('refuses a token for another application, another team, or out of its time', async () => {
    const cases = [
      claims({ aud: ['aud-saltmarsh'] }),
      claims({ iss: 'https://saltmarsh.cloudflareaccess.com' }),
      claims({ exp: NOW - 120 }),
      claims({ nbf: NOW + 120 }),
      claims({ email: undefined }),
    ];
    for (const c of cases) {
      expect(await accessPrincipal(req(await key.sign(c)), opts()), JSON.stringify(c)).toBeNull();
    }
  });

  it('refuses a tampered token and one with another algorithm', async () => {
    const token = await key.sign(claims());
    const [h, , s] = token.split('.');
    const forged = `${h}.${enc(claims({ email: 'bob@harborlight.example' }))}.${s}`;
    expect(await accessPrincipal(req(forged), opts())).toBeNull();
    expect(
      await accessPrincipal(req(await key.sign(claims(), { alg: 'HS256' })), opts()),
    ).toBeNull();
  });

  it('refuses everything when the app has no audience configured', async () => {
    expect(await accessPrincipal(req(await key.sign(claims())), opts({ aud: '' }))).toBeNull();
  });

  it('fetches the keys again for a rotated key, but not for every unknown one', async () => {
    expect(await accessPrincipal(req(await key.sign(claims())), opts())).not.toBeNull();
    published = [key.jwk, rotated.jwk];
    // Within 30s of the last fetch an unknown kid does not fetch again.
    const fresh = await rotated.sign(claims());
    expect(await accessPrincipal(req(fresh), opts())).toBeNull();
    expect(fetches).toBe(1);
    // Later, it does, and the rotated key is accepted.
    expect(await accessPrincipal(req(fresh), opts({ now: () => NOW + 60 }))).not.toBeNull();
    expect(fetches).toBe(2);
  });

  it('keeps verifying with the keys it holds when a refresh after the TTL fails', async () => {
    const token = await key.sign(claims({ exp: NOW + 7200 }));
    expect(await accessPrincipal(req(token), opts())).not.toBeNull();
    expect(fetches).toBe(1);
    // The cache has expired and the certs endpoint is down.
    const later = NOW + 3601;
    const down = opts({
      now: () => later,
      fetchCerts: async () => {
        fetches++;
        throw new Error('access certs: HTTP 503');
      },
    });
    expect((await accessPrincipal(req(token), down))?.id).toBe('access:user-0001');
    expect(fetches).toBe(2);
    // The next request inside 30s uses the stale keys without fetching again.
    expect(await accessPrincipal(req(token), down)).not.toBeNull();
    expect(fetches).toBe(2);
    // An endpoint that answers with no usable key is a failure too.
    const empty = opts({
      now: () => later + 60,
      fetchCerts: async () => {
        fetches++;
        return { keys: [] };
      },
    });
    expect(await accessPrincipal(req(token), empty)).not.toBeNull();
    expect(fetches).toBe(3);
    // A token signed by a key never held is still nobody.
    const stranger = await signer('k8');
    expect(await accessPrincipal(req(await stranger.sign(claims())), down)).toBeNull();
  });

  it('makes one fetch for many requests that arrive together with no keys held', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const slow = opts({
      fetchCerts: async () => {
        fetches++;
        await gate;
        return { keys: published };
      },
    });
    const token = await key.sign(claims());
    const all = Array.from({ length: 8 }, () => accessPrincipal(req(token), slow));
    release();
    const who = await Promise.all(all);
    expect(who.every((p) => p?.id === 'access:user-0001')).toBe(true);
    expect(fetches).toBe(1);
  });

  it('refuses a token signed by a key the team never published', async () => {
    const stranger = await signer('k9');
    expect(await accessPrincipal(req(await stranger.sign(claims())), opts())).toBeNull();
  });

  it('reads the team domain in any form a config holds', () => {
    expect(normalizeTeamDomain(' https://harborlight.cloudflareaccess.com/ ')).toBe(TEAM);
    expect(normalizeTeamDomain(TEAM)).toBe(TEAM);
  });
});

describe('accessMiddleware', () => {
  it('answers 403 without a token and sets the person with one', async () => {
    // Options may be read per request, as a Worker reads them from c.env.
    const mw = accessMiddleware(() => opts());
    const set: unknown[] = [];
    let reached = 0;
    const ctx = (r: Request) => ({
      req: { raw: r },
      set: (_k: 'principal', v: unknown) => set.push(v),
    });
    const denied = await mw(ctx(req()), async () => {
      reached++;
    });
    expect(denied?.status).toBe(403);
    expect(reached).toBe(0);
    const allowed = await mw(ctx(req(await key.sign(claims()))), async () => {
      reached++;
    });
    expect(allowed).toBeUndefined();
    expect(reached).toBe(1);
    expect((set[0] as { email: string }).email).toBe('alice@harborlight.example');
  });
});
