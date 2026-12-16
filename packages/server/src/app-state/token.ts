/**
 * The app state socket's token: proof that the server served doc D on board
 * W to viewer V, with role R, a few minutes ago.
 *
 * The page asking is an attached app in a frame with an opaque origin, so its
 * `Origin` is `null`, like every sandboxed page's. The server writes this
 * token into the frame's HTML when it serves it (`seed.ts`), and the socket
 * opens only with it. The scheme is app voice's (`app-voice/token.ts`), under
 * a key domain of its own, so neither token opens the other's socket.
 *
 * `as1.<ws>.<doc>.<viewer>.<role>.<exp>`, each id base64url so a dot in one
 * cannot move a field. The role is `edit` or `view`: what the reader could
 * do when the frame was served. The upgrade checks it again against the
 * reader's membership as it stands then (`gate.ts`), so a member demoted
 * after the frame was served writes nothing. It expires ten minutes after it
 * is made; an open socket is sent a fresh one every four (`relay.ts`).
 */
import { type TokenFormat, mintToken, tokenKey, verifyToken } from '../auth/signed-token.ts';

const VERSION = 'as1';

/** How long a token opens the socket. */
export const APP_STATE_TOKEN_TTL_MS = 10 * 60_000;
/** How often an open socket is sent a fresh token. */
export const APP_STATE_TOKEN_REFRESH_MS = 4 * 60_000;

export type AppStateRole = 'edit' | 'view';

export interface AppStateClaims {
  workspaceId: string;
  docId: string;
  viewer: string;
  role: AppStateRole;
  /** ms epoch, whole seconds. */
  expiresAt: number;
}

const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64url');
const B64 = /^[A-Za-z0-9_-]{1,512}$/;
const unb64 = (s: string): string | null =>
  B64.test(s) ? Buffer.from(s, 'base64url').toString('utf8') : null;

export const appStateToken: TokenFormat<AppStateClaims> = {
  keyDomain: 'cw-app-state-token-v1',
  tags: [VERSION],
  encode: (c) =>
    [
      VERSION,
      b64(c.workspaceId),
      b64(c.docId),
      b64(c.viewer),
      c.role,
      Math.floor(c.expiresAt / 1000).toString(36),
    ].join('.'),
  decode(payload) {
    const [version, ws, doc, viewer, role, exp, ...rest] = payload.split('.');
    if (version !== VERSION || rest.length > 0 || !ws || !doc || !viewer || !exp) return null;
    if (role !== 'edit' && role !== 'view') return null;
    const workspaceId = unb64(ws);
    const docId = unb64(doc);
    const who = unb64(viewer);
    if (!/^[0-9a-z]{1,12}$/.test(exp) || workspaceId === null || docId === null || who === null) {
      return null;
    }
    return { workspaceId, docId, viewer: who, role, expiresAt: Number.parseInt(exp, 36) * 1000 };
  },
  expiresAt: (c) => c.expiresAt,
};

export function appStateTokenKey(cookieKey: string): string {
  return tokenKey(cookieKey, appStateToken);
}

export function mintAppStateToken(
  key: string,
  workspaceId: string,
  docId: string,
  viewer: string,
  role: AppStateRole,
  now: number = Date.now(),
): { token: string; expiresAt: number } {
  const expiresAt = Math.floor((now + APP_STATE_TOKEN_TTL_MS) / 1000) * 1000;
  const claims = { workspaceId, docId, viewer, role, expiresAt };
  return { token: mintToken(appStateToken, claims, key), expiresAt };
}

export type AppStateTokenCheck =
  | { ok: true; viewer: string; role: AppStateRole }
  | { ok: false; reason: string };

/** Whether `value` opens the socket of doc `docId` on board `workspaceId`,
 *  and for whom. */
export function checkAppStateToken(
  key: string,
  value: string | null,
  workspaceId: string,
  docId: string,
  now: number = Date.now(),
): AppStateTokenCheck {
  const v = verifyToken(appStateToken, value, key, now);
  if (!v.ok) return { ok: false, reason: v.reason };
  if (v.claims.workspaceId !== workspaceId || v.claims.docId !== docId) {
    return { ok: false, reason: 'other_doc' };
  }
  return { ok: true, viewer: v.claims.viewer, role: v.claims.role };
}
