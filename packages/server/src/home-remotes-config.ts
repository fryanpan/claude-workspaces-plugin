/**
 * The file that tells Home which boards other servers hold and how to reach
 * them: its shape, its check, and the reads that refuse a file others can
 * open, for it and for the private keys it names.
 * `home-remotes.ts` does the pulling.
 */
import { type KeyObject, createPrivateKey } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { parseBoardOrigins } from '../../../infra/board-router-worker/worker.js';
import { BOARD_TOKEN } from './home-remote-tokens.ts';
import type { RemoteHosts } from './review-plan.ts';

export interface ServiceToken {
  clientId: string;
  clientSecret: string;
}

export interface HomeRemotesConfig {
  /** The one address, as an https origin. */
  address: string;
  /** This machine's origin hostname in the table, or '' for none. */
  self: string;
  /** Board id → the origin hostname that holds it. */
  table: Map<string, string>;
  /** Origin hostname → the Access service token the Mac sends it. */
  tokens: Map<string, ServiceToken>;
  /** Board id → the board agent token (`at2`) the Mac pulls it with. */
  boardTokens: Map<string, string>;
  /** Origin hostname → its project's own address, as an https origin. */
  addresses: Map<string, string>;
  /** Origin hostname → the file holding the private key the owner's answers
   *  to that server are signed with (`auth/home-answer-signature.ts`). */
  answerKeys: Map<string, string>;
}

const TOKEN_PART = /^[A-Za-z0-9._-]{1,256}$/;

/**
 * The config file's contents, or a reason it was refused. Fails closed: any
 * bad part refuses the whole file, so a typo pulls nothing rather than
 * something unintended.
 *
 * ```json
 * {"address": "https://<one address>",
 *  "self": "<this machine's origin hostname>",
 *  "boardOrigins": {"<origin hostname>": ["<board id>", ...]},
 *  "serviceTokens": {"<origin hostname>": {"clientId": "…", "clientSecret": "…"}},
 *  "boardTokens": {"<board id>": "at2.…"},
 *  "addresses": {"<origin hostname>": "https://<its project's host>"},
 *  "answerKeys": {"<origin hostname>": "/<absolute path to a private key file>"}}
 * ```
 *
 * Every remote board needs a service token for its origin, a board token of
 * its own, or both. Either map may be left out when the other covers every
 * board.
 *
 * `addresses` is optional, and so is each entry: an origin it does not name is
 * pulled through the one address.
 *
 * `answerKeys` is optional, and so is each entry: an item of an origin it does
 * not name is shown on Home and answered on its own board. A path that is not
 * absolute refuses the file. A key file that cannot be used does not: only
 * answering that server is off (`home-remote-answers.ts`).
 */
export function parseHomeRemotesConfig(raw: string): HomeRemotesConfig | { error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { error: 'not JSON' };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { error: 'not a JSON object' };
  }
  const c = parsed as Record<string, unknown>;
  let address: URL;
  try {
    address = new URL(String(c.address));
  } catch {
    return { error: 'address is not a URL' };
  }
  if (address.protocol !== 'https:' || address.origin !== String(c.address).replace(/\/$/, '')) {
    return { error: 'address must be a bare https origin' };
  }
  const self = typeof c.self === 'string' ? c.self : '';
  const table = parseBoardOrigins(JSON.stringify(c.boardOrigins ?? null));
  if (!table) return { error: 'boardOrigins is not a valid routing table' };
  const boardTokens = new Map<string, string>();
  const rawBoardTokens = c.boardTokens ?? {};
  if (!isPlainObject(rawBoardTokens)) return { error: 'boardTokens must be an object' };
  for (const [boardId, value] of Object.entries(rawBoardTokens)) {
    const origin = table.get(boardId);
    if (origin === undefined || origin === self) {
      return { error: `boardTokens names ${boardId}, which no other server holds` };
    }
    if (typeof value !== 'string' || !BOARD_TOKEN.test(value)) {
      return { error: `the board token for ${boardId} is not an at2 token` };
    }
    boardTokens.set(boardId, value);
  }
  const tokens = new Map<string, ServiceToken>();
  const rawTokens = c.serviceTokens ?? {};
  if (!isPlainObject(rawTokens)) return { error: 'serviceTokens must be an object' };
  for (const origin of new Set(table.values())) {
    if (origin === self) continue;
    const t = rawTokens[origin] as Record<string, unknown> | undefined;
    const covered = [...table].every(([b, o]) => o !== origin || boardTokens.has(b));
    if (t === undefined && covered) continue;
    const clientId = t?.clientId;
    const clientSecret = t?.clientSecret;
    if (
      typeof clientId !== 'string' ||
      typeof clientSecret !== 'string' ||
      !TOKEN_PART.test(clientId) ||
      !TOKEN_PART.test(clientSecret)
    ) {
      return { error: `no valid service token for ${origin}` };
    }
    tokens.set(origin, { clientId, clientSecret });
  }
  const addresses = new Map<string, string>();
  const rawAddresses = c.addresses ?? {};
  if (rawAddresses === null || typeof rawAddresses !== 'object' || Array.isArray(rawAddresses)) {
    return { error: 'addresses must be an object' };
  }
  const origins = new Set(table.values());
  for (const [origin, value] of Object.entries(rawAddresses)) {
    if (!origins.has(origin)) return { error: `addresses names ${origin}, which holds no board` };
    const own = bareHttpsOrigin(value);
    if (!own) return { error: `the address for ${origin} must be a bare https origin` };
    addresses.set(origin, own);
  }
  const answerKeys = new Map<string, string>();
  const rawKeys = c.answerKeys ?? {};
  if (!isPlainObject(rawKeys)) return { error: 'answerKeys must be an object' };
  for (const [origin, path] of Object.entries(rawKeys)) {
    if (!origins.has(origin) || origin === self) {
      return { error: `answerKeys names ${origin}, which is not another server` };
    }
    if (typeof path !== 'string' || !isAbsolute(path)) {
      return { error: `the answer key for ${origin} must be an absolute path` };
    }
    answerKeys.set(origin, path);
  }
  return { address: address.origin, self, table, tokens, boardTokens, addresses, answerKeys };
}

/**
 * The hosts a link to this remote board may be written with: its server's
 * origin hostname, its project address when `addresses` names one, and the one
 * address, where the router places a board by its id.
 */
export function remoteHostsOf(config: HomeRemotesConfig, boardId: string): RemoteHosts {
  const shared = new URL(config.address).host;
  const origin = config.table.get(boardId);
  const address = origin === undefined ? undefined : config.addresses.get(origin);
  const own = new Set<string>();
  if (origin !== undefined) own.add(origin);
  if (address !== undefined) own.add(new URL(address).host);
  // Never another server's alone, whatever the file says: our boards use it.
  own.delete(shared);
  return { own, shared };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** The value as an https origin with nothing after it, or null. */
function bareHttpsOrigin(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  return url.protocol === 'https:' && url.origin === value.replace(/\/$/, '') ? url.origin : null;
}

/**
 * The config `CW_HOME_REMOTES_FILE` names, or null when it is unset. A file
 * anyone but its owner can read is refused, since it holds service token
 * secrets. Every refusal is logged and pulls nothing.
 */
export function homeRemotesFromEnv(
  env: Record<string, string | undefined>,
): HomeRemotesConfig | null {
  const path = env.CW_HOME_REMOTES_FILE?.trim();
  if (!path) return null;
  try {
    if ((statSync(path).mode & 0o077) !== 0) {
      console.error(`[home-remotes] IGNORING ${path}: readable by others; chmod 600 it.`);
      return null;
    }
    const config = parseHomeRemotesConfig(readFileSync(path, 'utf8'));
    if ('error' in config) {
      console.error(`[home-remotes] IGNORING ${path}: ${config.error}.`);
      return null;
    }
    return config;
  } catch {
    console.error(`[home-remotes] IGNORING ${path}: it could not be read.`);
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
