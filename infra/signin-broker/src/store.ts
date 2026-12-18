/**
 * The sign-in service's rows (`migrations/0001_signin.sql`). Every value a
 * browser or a server later presents is stored as its SHA-256 only, and
 * every read is a `DELETE … RETURNING`, so one presentation is all a value
 * ever gets, however many arrive at once.
 */
import { createHash, randomBytes } from 'node:crypto';

/** The part of a D1 binding this uses. */
export interface Statement {
  bind(...values: (string | number)[]): Statement;
  first<T>(): Promise<T | null>;
  run(): Promise<unknown>;
}
export interface Db {
  prepare(sql: string): Statement;
}

/** Who Google said signed in: what a board reads, and nothing else. */
export interface Profile {
  sub: string;
  email: string;
  email_verified: boolean;
  name?: string;
  hd?: string;
}

/** What a finished sign-in is good for: one board, one address, one verifier. */
export interface Binding {
  host: string;
  redirectUri: string;
  challenge: string;
}

export interface Attempt extends Binding {
  clientState: string;
  googleVerifier: string;
  nonce: string;
}

export const ATTEMPT_TTL_MS = 10 * 60_000;
export const GRANT_TTL_MS = 60_000;

export const sha256 = (value: string): string =>
  createHash('sha256').update(value).digest('base64url');

/** 32 random bytes, base64url: 43 characters. */
export const randomValue = (): string => randomBytes(32).toString('base64url');

export function createStore(db: Db, now: () => number) {
  return {
    async saveAttempt(state: string, cookie: string, a: Attempt): Promise<void> {
      await db
        .prepare(
          `INSERT INTO attempts (state_hash, cookie_hash, host, redirect_uri, client_state,
             challenge, google_verifier, nonce, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          sha256(state),
          sha256(cookie),
          a.host,
          a.redirectUri,
          a.clientState,
          a.challenge,
          a.googleVerifier,
          a.nonce,
          now() + ATTEMPT_TTL_MS,
        )
        .run();
    },

    /**
     * The attempt this state and this browser's cookie name, spent. The cookie
     * is part of the match, so another browser holding the state cannot spend it.
     */
    async takeAttempt(state: string, cookie: string): Promise<Attempt | null> {
      const row = await db
        .prepare(
          `DELETE FROM attempts WHERE state_hash = ? AND cookie_hash = ?
           RETURNING host, redirect_uri AS redirectUri, client_state AS clientState, challenge,
             google_verifier AS googleVerifier, nonce, expires_at AS expiresAt`,
        )
        .bind(sha256(state), sha256(cookie))
        .first<Attempt & { expiresAt: number }>();
      return row && row.expiresAt > now() ? row : null;
    },

    /** A one-use code for a finished sign-in. Only its hash is kept. */
    async issueCode(binding: Binding, profile: Profile): Promise<string> {
      const code = randomValue();
      await db
        .prepare(
          `INSERT INTO grants (code_hash, host, redirect_uri, challenge, profile, expires_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          sha256(code),
          binding.host,
          binding.redirectUri,
          binding.challenge,
          JSON.stringify(profile),
          now() + GRANT_TTL_MS,
        )
        .run();
      return code;
    },

    /**
     * Spend a code. It is gone whatever the caller then makes of its binding,
     * so a code shown by the wrong board is dead for the right one too.
     */
    async takeCode(code: string): Promise<(Binding & { profile: string }) | null> {
      const row = await db
        .prepare(
          `DELETE FROM grants WHERE code_hash = ?
           RETURNING host, redirect_uri AS redirectUri, challenge, profile, expires_at AS expiresAt`,
        )
        .bind(sha256(code))
        .first<Binding & { profile: string; expiresAt: number }>();
      return row && row.expiresAt > now() ? row : null;
    },

    /** A one-use token for `/userinfo`. `profile` is the grant's stored JSON. */
    async issueToken(profile: string): Promise<string> {
      const token = randomValue();
      await db
        .prepare('INSERT INTO access_tokens (token_hash, profile, expires_at) VALUES (?, ?, ?)')
        .bind(sha256(token), profile, now() + GRANT_TTL_MS)
        .run();
      return token;
    },

    async takeToken(token: string): Promise<Profile | null> {
      const row = await db
        .prepare(
          `DELETE FROM access_tokens WHERE token_hash = ?
           RETURNING profile, expires_at AS expiresAt`,
        )
        .bind(sha256(token))
        .first<{ profile: string; expiresAt: number }>();
      return row && row.expiresAt > now() ? (JSON.parse(row.profile) as Profile) : null;
    },

    /** Delete what expired unused. The cron trigger's whole job. */
    async sweep(): Promise<void> {
      for (const table of ['attempts', 'grants', 'access_tokens']) {
        await db.prepare(`DELETE FROM ${table} WHERE expires_at <= ?`).bind(now()).run();
      }
    },

    /** Are the tables there? */
    async ready(): Promise<boolean> {
      for (const table of ['attempts', 'grants', 'access_tokens']) {
        await db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).first();
      }
      return true;
    },
  };
}

export type Store = ReturnType<typeof createStore>;
