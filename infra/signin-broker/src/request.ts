/**
 * What the sign-in service accepts, read off a request. Everything here
 * answers null or false for a value it does not know, and the caller refuses.
 */
import { timingSafeEqual } from 'node:crypto';
import {
  BOARD_CALLBACK_PATH,
  brokerSecretFor,
} from '../../../packages/server/src/auth/signin-broker-client.ts';
import { projectOfHost } from '../../board-router-worker/worker.js';
import { sha256 } from './store.ts';

/** The Mac's own board host, and the name every project's host is built from. */
export const ONE_ADDRESS = 'workspaces.fryanpan.com';

/**
 * May the board at `host` sign people in here? The Mac's address, and what
 * the board router accepts as a project's hostname: the same function reads
 * both, so the two cannot disagree.
 */
export const isBoardHost = (host: string): boolean =>
  host === ONE_ADDRESS || projectOfHost(host, ONE_ADDRESS) !== null;

const boardCallback = (host: string): string => `https://${host}${BOARD_CALLBACK_PATH}`;

/** A parameter that appears exactly once, or null. */
export function one(params: URLSearchParams, name: string): string | null {
  const all = params.getAll(name);
  return all.length === 1 ? (all[0] ?? null) : null;
}

const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
/** Printable ASCII: a board's own state, handed back to it untouched. */
const STATE = /^[\x21-\x7e]{1,512}$/;

export interface AuthorizeRequest {
  host: string;
  redirectUri: string;
  clientState: string;
  challenge: string;
}

/** A board's request to start a sign-in, or null when any part of it is wrong. */
export function readAuthorize(params: URLSearchParams): AuthorizeRequest | null {
  const host = one(params, 'client_id');
  const clientState = one(params, 'state');
  const challenge = one(params, 'code_challenge');
  if (!host || !isBoardHost(host)) return null;
  const redirectUri = one(params, 'redirect_uri');
  if (redirectUri !== boardCallback(host)) return null;
  if (one(params, 'response_type') !== 'code') return null;
  if (one(params, 'code_challenge_method') !== 'S256') return null;
  if (!challenge || !CHALLENGE.test(challenge)) return null;
  if (!clientState || !STATE.test(clientState)) return null;
  return { host, redirectUri, clientState, challenge };
}

export interface TokenRequest {
  host: string;
  code: string;
  redirectUri: string;
  /** The PKCE challenge the presented verifier answers. */
  challenge: string;
}

/**
 * A board's request to redeem a code. `invalid_client` unless it shows the
 * secret derived for the host it names, checked before anything else so an
 * unknown caller learns and spends nothing.
 */
export function readToken(
  params: URLSearchParams,
  masterKey: string,
): TokenRequest | { error: 'invalid_client' | 'invalid_request' } {
  const host = one(params, 'client_id');
  const secret = one(params, 'client_secret');
  if (!host || !secret || !isBoardHost(host)) return { error: 'invalid_client' };
  if (!sameSecret(secret, brokerSecretFor(masterKey, host))) return { error: 'invalid_client' };
  const code = one(params, 'code');
  const redirectUri = one(params, 'redirect_uri');
  const verifier = one(params, 'code_verifier');
  if (one(params, 'grant_type') !== 'authorization_code') return { error: 'invalid_request' };
  if (!code || !redirectUri || !verifier || !VERIFIER.test(verifier)) {
    return { error: 'invalid_request' };
  }
  return { host, code, redirectUri, challenge: sha256(verifier) };
}

/** Compares hashes, so the time taken says nothing about either value or its length. */
export const sameSecret = (a: string, b: string): boolean =>
  timingSafeEqual(Buffer.from(sha256(a)), Buffer.from(sha256(b)));

/** The bearer token a request shows, or null. */
export const bearerOf = (headers: Headers): string | null =>
  /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(headers.get('authorization') ?? '')?.[1] ?? null;

/** One cookie's value, or null when it is absent or sent twice. */
export function cookieOf(headers: Headers, name: string): string | null {
  const values = (headers.get('cookie') ?? '')
    .split(';')
    .map((pair) => pair.trim())
    .filter((pair) => pair.startsWith(`${name}=`))
    .map((pair) => pair.slice(name.length + 1));
  return values.length === 1 ? (values[0] ?? null) : null;
}

/**
 * Who a rate limit counts: the address Cloudflare saw. An IPv6 customer holds
 * at least a /64, so only its first four groups count.
 */
export function callerKey(headers: Headers): string {
  const ip = (headers.get('cf-connecting-ip') ?? 'unknown').toLowerCase();
  if (!ip.includes(':')) return ip;
  const [head = '', tail] = ip.split('::');
  const left = head === '' ? [] : head.split(':');
  const right = tail ? tail.split(':') : [];
  const zeros = tail === undefined ? 0 : Math.max(0, 8 - left.length - right.length);
  return [...left, ...Array<string>(zeros).fill('0'), ...right].slice(0, 4).join(':');
}

const MAX_BODY_BYTES = 8 * 1024;

/** A form body, or null when it is not one or is larger than any real one. */
export async function readForm(req: Request): Promise<URLSearchParams | null> {
  const type = (req.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase();
  if (type !== 'application/x-www-form-urlencoded' || !req.body) return null;
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}
