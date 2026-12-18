/**
 * The signature on an answer the owner gives on Home to an item another
 * server holds (`home-remote-answers.ts` signs, `routes/home-answer.ts`
 * verifies).
 *
 * WHY NOT `signed-token.ts`. That module is an HMAC: whoever can check a
 * token can also make one. Here the checking side is a project machine in the
 * cloud, and a break-in there must yield nothing that can answer as the owner
 * on any other server. So this is Ed25519: the owner's own server holds the
 * private key, one per remote server, and the remote is configured with the
 * public half only.
 *
 * WHAT A SIGNATURE GRANTS. One answer, to one item, on one board, on one
 * server, within a minute, once. The claims name all of those, and the
 * receiving route does nothing else with them.
 *
 * The signature covers the exact bytes sent, after a prefix that names this
 * protocol, so nothing has to be spelled the same way twice: the receiver
 * checks the bytes and only then parses them.
 */
import {
  type KeyObject,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
} from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';

const DOMAIN = 'cw-home-answer-v1\n';
const VERSION = 1;

/** How long a signature is good for after it is made. */
export const ANSWER_TTL_MS = 60_000;
/** How far ahead of this machine's clock the signer's may be. */
export const ANSWER_SKEW_MS = 10_000;

/** The longest answer, in characters. */
export const MAX_ANSWER_TEXT = 20_000;
/** The most bytes a signed answer may be: the text at its longest, escaped
 *  and base64-encoded, with the other claims. */
export const MAX_ANSWER_BYTES = 200_000;

export interface HomeAnswerClaims {
  /** The origin of the server the answer is for. */
  aud: string;
  boardId: string;
  /** The item's queue key. */
  key: string;
  /** When the wait the owner was shown began (the row's `since`). A thread's
   *  key outlives each question on it, so this is what says which one. */
  since: number;
  text: string;
  /** The option the owner tapped, when it was one. */
  optionId?: string;
  /** Epoch ms when it was signed. */
  issuedAt: number;
  nonce: string;
}

/** What travels: the claims as base64url JSON, and the signature over them. */
export interface SignedHomeAnswer {
  claims: string;
  signature: string;
}

/** A new pair: the private half as PEM, the public half as one line. */
export function generateAnswerKeys(): { privateKey: string; publicKey: string } {
  const pair = generateKeyPairSync('ed25519');
  const jwk = pair.publicKey.export({ format: 'jwk' });
  return {
    privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKey: jwk.x ?? '',
  };
}

/** The public key `generateAnswerKeys` printed, or null when it is not one. */
export function parseAnswerPublicKey(value: string): KeyObject | null {
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) return null;
  try {
    return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: value }, format: 'jwk' });
  } catch {
    return null;
  }
}

/**
 * The private key in the file at `path`, or the reason it was refused. A file
 * anyone but its owner can open is refused. The reason never holds any of the
 * file's contents.
 */
export function readAnswerKey(path: string): KeyObject | { error: string } {
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return { error: 'it is not a file' };
    if ((stat.mode & 0o077) !== 0) return { error: 'others can read it; chmod 600 it' };
    const key = createPrivateKey(readFileSync(path, 'utf8'));
    return key.asymmetricKeyType === 'ed25519' ? key : { error: 'it is not an Ed25519 key' };
  } catch {
    return { error: 'it could not be read as a private key' };
  }
}

const signedBytes = (claims: string): Buffer => Buffer.from(`${DOMAIN}${claims}`);

/** Sign one answer now. The nonce is made here, so no two are the same. */
export function signHomeAnswer(
  key: KeyObject,
  answer: Omit<HomeAnswerClaims, 'issuedAt' | 'nonce'>,
  now: number = Date.now(),
): SignedHomeAnswer {
  const body = {
    v: VERSION,
    ...answer,
    issuedAt: now,
    nonce: randomBytes(18).toString('base64url'),
  };
  const claims = Buffer.from(JSON.stringify(body)).toString('base64url');
  return { claims, signature: sign(null, signedBytes(claims), key).toString('base64url') };
}

/** Why an answer was refused. For tests and the server's own log; the caller
 *  is told only that it was. */
export type HomeAnswerFailure =
  | 'malformed'
  | 'bad_signature'
  | 'wrong_server'
  | 'wrong_board'
  | 'expired'
  | 'replayed';

/**
 * Remembers every nonce until its signature has expired. `startedAt` is when
 * this process began: one signed before that may have been used in the last
 * process, whose nonces are gone, so it is refused.
 */
export class HomeAnswerNonces {
  private readonly seen = new Map<string, number>();
  constructor(private readonly startedAt: number) {}

  /** True the first time, and only when a restart cannot have hidden a use. */
  take(nonce: string, issuedAt: number, now: number): boolean {
    for (const [n, until] of this.seen) if (until < now) this.seen.delete(n);
    // A signer ahead of this clock could have signed in the last process
    // with a time after this one began, hence the skew.
    if (issuedAt < this.startedAt + ANSWER_SKEW_MS) return false;
    if (this.seen.has(nonce)) return false;
    this.seen.set(nonce, issuedAt + ANSWER_TTL_MS);
    return true;
  }
}

/**
 * The claims `raw` attests to, or why it does not. The signature is checked
 * before anything is parsed, and the nonce is taken last, so only a genuine
 * signature for this server and board is ever remembered.
 */
export function verifyHomeAnswer(
  raw: unknown,
  expect: { key: KeyObject; origin: string; boardId: string; nonces: HomeAnswerNonces },
  now: number = Date.now(),
): { ok: true; claims: HomeAnswerClaims } | { ok: false; reason: HomeAnswerFailure } {
  const { claims, signature } = (raw ?? {}) as { claims?: unknown; signature?: unknown };
  if (typeof claims !== 'string' || typeof signature !== 'string') {
    return { ok: false, reason: 'malformed' };
  }
  if (!/^[A-Za-z0-9_-]+$/.test(claims) || !/^[A-Za-z0-9_-]{86}$/.test(signature)) {
    return { ok: false, reason: 'malformed' };
  }
  if (!verify(null, signedBytes(claims), expect.key, Buffer.from(signature, 'base64url'))) {
    return { ok: false, reason: 'bad_signature' };
  }
  const c = parseClaims(claims);
  if (!c) return { ok: false, reason: 'malformed' };
  if (c.aud !== expect.origin) return { ok: false, reason: 'wrong_server' };
  if (c.boardId !== expect.boardId) return { ok: false, reason: 'wrong_board' };
  if (now >= c.issuedAt + ANSWER_TTL_MS || c.issuedAt > now + ANSWER_SKEW_MS) {
    return { ok: false, reason: 'expired' };
  }
  if (!expect.nonces.take(c.nonce, c.issuedAt, now)) return { ok: false, reason: 'replayed' };
  return { ok: true, claims: c };
}

function parseClaims(encoded: string): HomeAnswerClaims | null {
  let c: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (parsed === null || typeof parsed !== 'object') return null;
    c = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  const str = (v: unknown, max: number): string | null =>
    typeof v === 'string' && v.length > 0 && v.length <= max ? v : null;
  const aud = str(c.aud, 512);
  const boardId = str(c.boardId, 128);
  const key = str(c.key, 512);
  const text = str(c.text, MAX_ANSWER_TEXT);
  const nonce = str(c.nonce, 64);
  const optionId = c.optionId === undefined ? undefined : str(c.optionId, 200);
  if (c.v !== VERSION || !aud || !boardId || !key || !text || !nonce || optionId === null) {
    return null;
  }
  if (typeof c.issuedAt !== 'number' || !Number.isSafeInteger(c.issuedAt)) return null;
  if (typeof c.since !== 'number' || !Number.isSafeInteger(c.since)) return null;
  return {
    aud,
    boardId,
    key,
    since: c.since,
    text,
    ...(optionId !== undefined ? { optionId } : {}),
    issuedAt: c.issuedAt,
    nonce,
  };
}
