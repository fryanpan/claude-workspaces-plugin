/**
 * One browser's trip to Google and back, kept in that browser's own cookie
 * and nowhere else, so starting a sign-in writes nothing: a flood of starts
 * has no database to fill.
 *
 * The cookie is signed and not encrypted, so it holds nothing secret. The two
 * values that are, Google's PKCE verifier and the nonce before it is sent, are
 * derived from the master key and the attempt's state instead, each under a
 * key domain of its own.
 *
 * Nothing here makes an attempt single-use. Google does: its code works once,
 * and only with this attempt's verifier.
 */
import {
  type TokenFormat,
  mintToken,
  tokenClaims,
  tokenKey,
} from '../../../packages/server/src/auth/signed-token.ts';
import type { AuthorizeRequest } from './request.ts';

export const ATTEMPT_TTL_MS = 10 * 60_000;

/** What the board asked for, the state Google was sent, and when it ends (ms). */
export interface Attempt extends AuthorizeRequest {
  googleState: string;
  expiresAt: number;
}

const FORMAT: TokenFormat<Attempt> = {
  keyDomain: 'cw-signin-attempt-v1',
  tags: ['sa1'],
  encode: (a) =>
    `sa1.${Buffer.from(
      JSON.stringify([
        a.host,
        a.redirectUri,
        a.clientState,
        a.challenge,
        a.googleState,
        a.expiresAt,
      ]),
    ).toString('base64url')}`,
  decode: (payload) => {
    try {
      const parts: unknown = JSON.parse(
        Buffer.from(payload.slice('sa1.'.length), 'base64url').toString('utf8'),
      );
      if (!Array.isArray(parts) || parts.length !== 6) return null;
      const [host, redirectUri, clientState, challenge, googleState, expiresAt] =
        parts as unknown[];
      return typeof host === 'string' &&
        typeof redirectUri === 'string' &&
        typeof clientState === 'string' &&
        typeof challenge === 'string' &&
        typeof googleState === 'string' &&
        typeof expiresAt === 'number'
        ? { host, redirectUri, clientState, challenge, googleState, expiresAt }
        : null;
    } catch {
      return null;
    }
  },
  expiresAt: (a) => a.expiresAt,
};

/** The cookie's value for an attempt that starts now. */
export const attemptCookie = (
  masterKey: string,
  asked: AuthorizeRequest,
  googleState: string,
  now: number,
): string =>
  mintToken(
    FORMAT,
    { ...asked, googleState, expiresAt: now + ATTEMPT_TTL_MS },
    tokenKey(masterKey, FORMAT),
  );

/** The attempt `cookie` holds, if it is ours, not over, and the one `googleState` names. */
export function readAttempt(
  masterKey: string,
  cookie: string,
  googleState: string,
  now: number,
): Attempt | null {
  const attempt = tokenClaims(FORMAT, cookie, tokenKey(masterKey, FORMAT), now);
  return attempt?.googleState === googleState ? attempt : null;
}

/** Google's PKCE verifier and the nonce for the attempt `googleState` names. */
export const attemptSecrets = (
  masterKey: string,
  googleState: string,
): { verifier: string; nonce: string } => ({
  verifier: tokenKey(masterKey, { keyDomain: `cw-signin-google-verifier-v1:${googleState}` }),
  nonce: tokenKey(masterKey, { keyDomain: `cw-signin-google-nonce-v1:${googleState}` }),
});
