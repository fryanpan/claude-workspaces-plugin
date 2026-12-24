/**
 * What the app's one secret signs for a connected agent: the key the agent
 * sends, the agent's id, and a mark that says which secret a stored row was
 * made under.
 *
 * Each has its own signing key, derived from the secret with a purpose
 * label, so a value the app signs for something else with the same secret (a
 * session cookie, say) never reads as an agent's key. Change the secret and
 * nothing made under the old one is accepted, with no list to clear.
 *
 * WebCrypto only: this runs in workerd with no Node APIs. The compare is
 * `crypto.subtle.verify`, which takes the same time wherever two MACs differ.
 */
import { base64Url, base64UrlBytes } from '../text/base64url.ts';

const PURPOSE = 'cw-app-kit/agent-connect/';
const CODE_PREFIX = 'ac1_';
const KEY_TAG = 'ak1';
/** A link code's shape: 256 random bits after the prefix. */
export const CONNECT_CODE = /^ac1_[A-Za-z0-9_-]{43}$/;
const KEY = /^ak1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/;
/** Longer than any key this module makes. */
const KEY_MAX = 4096;
/** The shortest secret accepted, in characters. */
export const SECRET_MIN = 32;

/** What a key says, covered by its signature. */
export interface KeyClaims {
  app: string;
  owner: string;
  agent: string;
  rights: string[];
  grant: string;
  /** Milliseconds since the epoch. */
  exp: number;
}

export interface ConnectKeys {
  /** Which secret this is, for a stored row. Says nothing about the secret. */
  epoch: string;
  /** The same id for the same owner on the same app, in letters, digits,
   *  `_` and `-`. It does not reveal the owner's id. */
  agentId(app: string, owner: string): Promise<string>;
  sign(claims: KeyClaims): Promise<string>;
  /** The claims of a key signed here, or `null` for anything else. Never
   *  throws, and does not look at the expiry. */
  verify(value: string): Promise<KeyClaims | null>;
}

const utf8 = new TextEncoder();

const hmacKey = (raw: BufferSource): Promise<CryptoKey> =>
  crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);

const mac = async (key: CryptoKey, text: string): Promise<Uint8Array<ArrayBuffer>> =>
  new Uint8Array(await crypto.subtle.sign('HMAC', key, utf8.encode(text)));

export function newCode(): string {
  return `${CODE_PREFIX}${base64Url(crypto.getRandomValues(new Uint8Array(32)))}`;
}

/** The only form of a code that is stored. */
export async function hashCode(code: string): Promise<string> {
  return base64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8.encode(code))));
}

function claimsOf(value: unknown): KeyClaims | null {
  if (!value || typeof value !== 'object') return null;
  const { app, owner, agent, rights, grant, exp } = value as Record<string, unknown>;
  if (typeof app !== 'string' || typeof owner !== 'string') return null;
  if (typeof agent !== 'string' || typeof grant !== 'string' || typeof exp !== 'number') {
    return null;
  }
  if (!Array.isArray(rights) || !rights.every((r) => typeof r === 'string')) return null;
  return { app, owner, agent, rights, grant, exp };
}

export async function connectKeys(secret: string): Promise<ConnectKeys> {
  const base = await hmacKey(utf8.encode(secret));
  const derive = async (label: string): Promise<CryptoKey> =>
    hmacKey(await mac(base, `${PURPOSE}${label}`));
  const [signing, naming, marking] = await Promise.all([
    derive('key/v1'),
    derive('agent-id/v1'),
    derive('epoch/v1'),
  ]);
  return {
    epoch: base64Url(await mac(marking, 'epoch')),
    async agentId(app, owner) {
      return base64Url(await mac(naming, JSON.stringify([app, owner]))).slice(0, 22);
    },
    async sign(claims) {
      const signed = `${KEY_TAG}.${base64Url(utf8.encode(JSON.stringify(claims)))}`;
      return `${signed}.${base64Url(await mac(signing, signed))}`;
    },
    async verify(value) {
      if (value.length > KEY_MAX) return null;
      const m = KEY.exec(value);
      if (!m) return null;
      const [, body, tail] = m as unknown as [string, string, string];
      const given = base64UrlBytes(tail);
      // 43 characters hold two spare bits; only the spelling made here counts.
      if (!given || base64Url(given) !== tail) return null;
      const signed = utf8.encode(`${KEY_TAG}.${body}`);
      if (!(await crypto.subtle.verify('HMAC', signing, given, signed))) return null;
      const json = base64UrlBytes(body);
      if (!json) return null;
      try {
        return claimsOf(JSON.parse(new TextDecoder().decode(json)));
      } catch {
        return null;
      }
    },
  };
}
