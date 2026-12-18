/**
 * The sign-in service's half with Google: the address a browser is sent to,
 * and the exchange of Google's code for a checked ID token.
 *
 * The token's signature is not checked, because the token is never taken from
 * a browser: it is read here from Google's own token endpoint, over TLS, in
 * answer to a request that carried the client secret. OpenID Connect Core
 * 3.1.3.7 (rule 6) allows that in place of the signature. Everything else it
 * says is checked: who issued it, for which client, when it ends, and that it
 * answers this attempt's nonce.
 */
import type { Profile } from './store.ts';

export interface GoogleUrls {
  authorize: string;
  token: string;
}

export const GOOGLE_URLS: GoogleUrls = {
  authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
  token: 'https://oauth2.googleapis.com/token',
};

const ISSUERS: readonly unknown[] = ['https://accounts.google.com', 'accounts.google.com'];
/** How far this clock and Google's may disagree. */
const CLOCK_SKEW_S = 60;
const EXCHANGE_TIMEOUT_MS = 10_000;

export function googleAuthorizeUrl(
  urls: GoogleUrls,
  p: { clientId: string; redirectUri: string; state: string; nonce: string; challenge: string },
): string {
  const url = new URL(urls.authorize);
  const query = {
    response_type: 'code',
    client_id: p.clientId,
    redirect_uri: p.redirectUri,
    scope: 'openid email profile',
    state: p.state,
    nonce: p.nonce,
    code_challenge: p.challenge,
    code_challenge_method: 'S256',
    // Google asks who this is every time, whatever the board asked for: "Sign
    // in again" depends on it, and the service keeps no session to skip it.
    prompt: 'select_account',
  };
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  return url.href;
}

/** Why an exchange gave no profile. These words are logged; nothing else is. */
export type GoogleFailure = 'google_unreachable' | 'google_refused_code' | 'google_bad_id_token';

export async function exchangeGoogleCode(
  urls: GoogleUrls,
  send: (request: Request) => Promise<Response>,
  p: {
    clientId: string;
    clientSecret: string;
    redirectUri: string;
    code: string;
    verifier: string;
    nonce: string;
    nowMs: number;
  },
): Promise<{ profile: Profile } | { failure: GoogleFailure }> {
  let body: unknown;
  try {
    const res = await send(
      new Request(urls.token, {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS),
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: p.clientId,
          client_secret: p.clientSecret,
          redirect_uri: p.redirectUri,
          code: p.code,
          code_verifier: p.verifier,
        }).toString(),
      }),
    );
    if (res.status !== 200) {
      await res.body?.cancel();
      return { failure: 'google_refused_code' };
    }
    body = await res.json();
  } catch {
    return { failure: 'google_unreachable' };
  }
  const idToken = (body as { id_token?: unknown } | null)?.id_token;
  const profile = typeof idToken === 'string' ? profileOf(idToken, p) : null;
  return profile ? { profile } : { failure: 'google_bad_id_token' };
}

/** The person a token from Google's own token endpoint names, or null. */
export function profileOf(
  idToken: string,
  expect: { clientId: string; nonce: string; nowMs: number },
): Profile | null {
  const claims = claimsOf(idToken);
  if (!claims) return null;
  const { iss, aud, azp, exp, nonce, sub, email } = claims;
  if (!ISSUERS.includes(iss)) return null;
  // One audience, ours. Google sends a string; a list is another client's shape.
  if (aud !== expect.clientId || (azp !== undefined && azp !== expect.clientId)) return null;
  if (typeof exp !== 'number' || exp + CLOCK_SKEW_S <= expect.nowMs / 1000) return null;
  if (nonce !== expect.nonce) return null;
  if (typeof sub !== 'string' || sub === '' || typeof email !== 'string' || email === '') {
    return null;
  }
  return {
    sub,
    email,
    email_verified: claims.email_verified === true,
    ...(typeof claims.name === 'string' ? { name: claims.name } : {}),
    ...(typeof claims.hd === 'string' ? { hd: claims.hd } : {}),
  };
}

function claimsOf(idToken: string): Record<string, unknown> | null {
  const parts = idToken.split('.');
  if (parts.length !== 3) return null;
  try {
    const claims: unknown = JSON.parse(Buffer.from(parts[1] ?? '', 'base64url').toString('utf8'));
    return typeof claims === 'object' && claims !== null && !Array.isArray(claims)
      ? (claims as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
