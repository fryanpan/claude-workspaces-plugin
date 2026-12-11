/**
 * The nested token: proof that a frame was put on a page by the app whose
 * page it loads, so an app can frame its own pages and nobody else's.
 *
 * ── Why a page needs one ──
 *
 * An app's page runs in a frame that only the board may hold
 * (`mockup-frame.ts`, `frame-host.ts`), so a page of the same app framed
 * inside it is refused by the browser. Nothing the browser sends says which
 * attachment is asking. In the opaque frame the parent has no origin, and no
 * `frame-ancestors` source matches one: measured in Chromium, `'self'`, `*`,
 * every scheme and the host's own name all refuse an opaque ancestor. On the
 * frame hostname every attachment shares one origin, so naming it would let
 * any attachment frame any other and read it.
 *
 * So the server writes a token into each frame of an app's own HTML, the
 * bridge puts it on the address of a frame that names the same app
 * (`widget/src/mock-nest.ts`), and a request carrying it is answered under a
 * framing policy its parent meets (`app-frame.ts`).
 *
 * ── What one grants ──
 *
 * `nf1.<board>.<doc>.<exp>`, each field base64url. It relaxes framing for
 * ONE app on ONE board and nothing else: every check on who may read the
 * page runs first and does not look at it. It is signed under a key of its
 * own, mixed with the reader it was served to, so a token one member copies
 * out of their page opens no frame in another reader's browser. It lasts
 * twelve hours, as the frame cookie does, because a page may add a frame at
 * any time while it is open.
 *
 * None of the existing schemes fits. The frame ticket and cookie open a whole
 * board's frames, the app voice token opens a socket, and the widget's
 * token names a person.
 */
import { type TokenFormat, mintToken, tokenKey, verifyToken } from './auth/signed-token.ts';
import { FRAME_COOKIE_TTL_MS } from './frame-ticket.ts';

/** The query parameter the bridge writes the token into. */
export const NESTED_PARAM = 'cw-nest';

const TAG = 'nf1';

interface NestedClaims {
  workspaceId: string;
  docId: string;
  /** ms epoch, whole seconds. */
  expiresAt: number;
}

const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64url');
const B64 = /^[A-Za-z0-9_-]{1,512}$/;
const unb64 = (s: string): string | null =>
  B64.test(s) ? Buffer.from(s, 'base64url').toString('utf8') : null;

const nestedFrame: TokenFormat<NestedClaims> = {
  keyDomain: 'cw-nested-frame-v1',
  tags: [TAG],
  encode: (c) =>
    `${TAG}.${b64(c.workspaceId)}.${b64(c.docId)}.${Math.floor(c.expiresAt / 1000).toString(36)}`,
  decode(payload) {
    const [tag, ws, doc, exp, ...rest] = payload.split('.');
    if (tag !== TAG || rest.length > 0 || !ws || !doc || !exp) return null;
    const workspaceId = unb64(ws);
    const docId = unb64(doc);
    if (!/^[0-9a-z]{1,12}$/.test(exp) || workspaceId === null || docId === null) return null;
    return { workspaceId, docId, expiresAt: Number.parseInt(exp, 36) * 1000 };
  },
  expiresAt: (c) => c.expiresAt,
};

/** The app a token is for, and the reader it is served to. */
export interface NestedScope {
  workspaceId: string;
  docId: string;
  /** Who is reading: `''` for the owner, else the visitor. In the key, so a
   *  member's address is never in a token the app's script can read. */
  reader: string;
}

/** The reader as a token names them, off the request's admission. */
export function nestedReader(visitor: boolean, member: string | null): string {
  return visitor ? `visitor:${member ?? ''}` : '';
}

const keyFor = (cookieKey: string, reader: string): string =>
  tokenKey(tokenKey(cookieKey, nestedFrame), { keyDomain: `reader:${reader}` });

/** A token for `scope`'s app to frame its own pages with. */
export function mintNestedToken(
  cookieKey: string,
  scope: NestedScope,
  now: number = Date.now(),
): string {
  const { workspaceId, docId, reader } = scope;
  return mintToken(
    nestedFrame,
    { workspaceId, docId, expiresAt: now + FRAME_COOKIE_TTL_MS },
    keyFor(cookieKey, reader),
  );
}

/** Whether `value` lets `scope`'s app be framed by its own page. Every
 *  failure is refused the same way; the reason is for the tests. */
export function checkNestedToken(
  cookieKey: string,
  value: string | null,
  scope: NestedScope,
  now: number = Date.now(),
): { ok: true } | { ok: false; reason: string } {
  const v = verifyToken(nestedFrame, value, keyFor(cookieKey, scope.reader), now);
  if (!v.ok) return { ok: false, reason: v.reason };
  return v.claims.workspaceId === scope.workspaceId && v.claims.docId === scope.docId
    ? { ok: true }
    : { ok: false, reason: 'other_app' };
}
