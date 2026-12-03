/**
 * Signing the broker in to Google: one consent screen, and the grant goes
 * straight to the Keychain.
 *
 * `start` builds Google's consent URL for the broker's own two scopes and
 * remembers a random `state` for ten minutes, with the redirect URI it named.
 * `finish` takes the code Google sent back, spends that state (once), trades
 * the code for a refresh token through the broker's own fetch, and stores the
 * token under the secret card's name. The token reaches no response, log or
 * error: every failure is a bare tag.
 *
 * The client id and secret are read from the secret cards the owner filled
 * (`broker-google-client-id`, `broker-google-client-secret`). Nothing here
 * writes them.
 *
 * PKCE as well as the client secret: each start makes a verifier, sends
 * its S256 challenge with the consent URL, and spends it in the exchange.
 *
 * No signed value: the state is a random nonce held in this process, so a
 * restart only means pressing the button again. It is spent on first use,
 * right or wrong, so a code cannot be replayed against it.
 */
import { createHash, randomBytes } from 'node:crypto';
import { type SendKeychain, cardHas, cardRead } from '../inbox/send-keychain.ts';
import type { SecretWriteResult } from '../secret-store.ts';
import { type FetchLike, GOOGLE_CARD_NAMES } from './google.ts';

export const BROKER_GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.compose',
  'https://www.googleapis.com/auth/calendar.events',
] as const;

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const STATE_TTL_MS = 10 * 60_000;
const MAX_STATES = 20;
const MAX_CODE = 2048;

const [CLIENT_ID, CLIENT_SECRET, REFRESH_TOKEN] = GOOGLE_CARD_NAMES;

export type SigninFailure =
  | 'client-not-set'
  | 'bad-state'
  | 'bad-code'
  | 'denied'
  | 'exchange-failed'
  | 'no-refresh-token'
  | 'scopes-missing'
  | 'store-failed';

export interface BrokerSigninDeps {
  keychain: SendKeychain;
  /** Writes one secret card's value (`secret-store.ts` `storeSecret`). */
  store: (service: string, value: string) => Promise<SecretWriteResult>;
  fetch: FetchLike;
  now?: () => number;
}

export interface BrokerSignin {
  /** Whether each card is filled. Reads no value. */
  status(): { clientSet: boolean; connected: boolean };
  start(redirectUri: string): { ok: true; url: string } | { ok: false; error: SigninFailure };
  finish(q: {
    code: string | null;
    state: string | null;
    error: string | null;
  }): Promise<{ ok: true } | { ok: false; error: SigninFailure }>;
}

export function createBrokerSignin(deps: BrokerSigninDeps): BrokerSignin {
  const now = deps.now ?? Date.now;
  const states = new Map<string, { redirectUri: string; verifier: string; until: number }>();

  const sweep = () => {
    for (const [k, v] of states) if (v.until <= now()) states.delete(k);
  };

  return {
    status: () => ({
      clientSet: cardHas(deps.keychain, CLIENT_ID) && cardHas(deps.keychain, CLIENT_SECRET),
      connected: cardHas(deps.keychain, REFRESH_TOKEN),
    }),

    start(redirectUri) {
      const clientId = cardRead(deps.keychain, CLIENT_ID);
      if (!clientId || !cardHas(deps.keychain, CLIENT_SECRET)) {
        return { ok: false, error: 'client-not-set' };
      }
      sweep();
      // The oldest goes first: a page pressed twenty times keeps its last.
      while (states.size >= MAX_STATES) states.delete(states.keys().next().value as string);
      const state = randomBytes(24).toString('base64url');
      // PKCE (RFC 7636): a code taken off the redirect is useless without
      // the verifier, which never leaves this process.
      const verifier = randomBytes(32).toString('base64url');
      states.set(state, { redirectUri, verifier, until: now() + STATE_TTL_MS });
      const q = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: BROKER_GOOGLE_SCOPES.join(' '),
        access_type: 'offline',
        // Without it Google sends no refresh token to a client it has seen.
        prompt: 'consent',
        include_granted_scopes: 'false',
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256',
        state,
      });
      return { ok: true, url: `${AUTH_URL}?${q}` };
    },

    async finish({ code, state, error }) {
      sweep();
      const held = state ? states.get(state) : undefined;
      if (!state || !held) return { ok: false, error: 'bad-state' };
      states.delete(state);
      if (error) return { ok: false, error: 'denied' };
      if (!code || code.length > MAX_CODE) return { ok: false, error: 'bad-code' };
      const clientId = cardRead(deps.keychain, CLIENT_ID);
      const clientSecret = cardRead(deps.keychain, CLIENT_SECRET);
      if (!clientId || !clientSecret) return { ok: false, error: 'client-not-set' };
      let data: { refresh_token?: unknown; scope?: unknown };
      try {
        const res = await deps.fetch(TOKEN_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            code,
            client_id: clientId,
            client_secret: clientSecret,
            redirect_uri: held.redirectUri,
            code_verifier: held.verifier,
            grant_type: 'authorization_code',
          }).toString(),
        });
        if (!res.ok) return { ok: false, error: 'exchange-failed' };
        data = (await res.json()) as typeof data;
      } catch {
        return { ok: false, error: 'exchange-failed' };
      }
      if (typeof data.refresh_token !== 'string' || data.refresh_token === '') {
        return { ok: false, error: 'no-refresh-token' };
      }
      // Google lets the reader untick a scope on the consent screen; a grant
      // missing one would fail every call of that service later.
      const granted = new Set(typeof data.scope === 'string' ? data.scope.split(' ') : []);
      if (!BROKER_GOOGLE_SCOPES.every((s) => granted.has(s))) {
        return { ok: false, error: 'scopes-missing' };
      }
      const stored = await deps.store(REFRESH_TOKEN, data.refresh_token);
      return stored.ok ? { ok: true } : { ok: false, error: 'store-failed' };
    },
  };
}
