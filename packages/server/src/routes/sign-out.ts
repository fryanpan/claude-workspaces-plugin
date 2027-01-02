/**
 * `POST /api/auth/logout`: end this device's own session, and say where the
 * page has to go so the person can really pick another account.
 *
 * Reloading is not enough. Behind Cloudflare Access the edge signs the same
 * person straight back in until its own logout page has run; the board's own
 * Google sign-in and the emailed-code sign-in each have a page of theirs. Only
 * the server knows which of them proved this request, so `next` is its answer:
 * an address on this origin, or null for a page that has only to reload.
 *
 * It ends one session, the caller's own, whatever their role: ending a
 * person's sessions everywhere is a roster operation (`revokeSessions`).
 */
import {
  HOST_SESSION_COOKIE,
  SESSION_COOKIE,
  clearedSessionCookieHeaders,
  verifySession,
} from '../auth/session.ts';
import { ACCESS_LOGOUT_PATH } from '../member-home.ts';
import type { OriginPolicy } from '../middleware/browser-origin.ts';
import { WRITE_VIA_HEADER } from '../mockup-frame.ts';
import { readCookie } from '../share/link-session.ts';
import { sameOriginPath } from './same-origin-path.ts';

export interface SignOutContext {
  emailSessionKey: () => string;
  sessionRevocations: { revoke: (sessionId: string) => unknown };
  isSecureRequest: (req: Request) => boolean;
  policyFor: (req: Request) => Pick<OriginPolicy, 'requestOrigin'>;
  sessionIdentityFor: (req: Request) => unknown | null;
  emailCodeSignIn: boolean;
  /** Non-null when the proof is a session of the board's own sign-in. */
  signInAgainPath?: (req: Request, next: string) => Promise<string | null>;
  /** Ends that session; the `Set-Cookie` values that clear it. Throws when it
   *  could not be ended. */
  endSignInSession?: (req: Request) => Promise<string[]>;
}

export interface SignOutRequest {
  req: Request;
  /** Did the sign-in door read an address off this request? */
  provenByAccess: () => boolean;
  /** Whether `/` lists boards here. One door has no list, so a person goes
   *  back to the page they were on. */
  hasList: boolean;
}

/** Where the board's own sign-in page is (`auth/board-signin.ts`). */
const SIGNIN_PAGE = '/auth/sign-in';

const answer = (status: number, body: unknown, cookies: readonly string[] = []): Response => {
  const headers = new Headers({ 'content-type': 'application/json', 'cache-control': 'no-store' });
  for (const c of cookies) headers.append('set-cookie', c);
  return new Response(JSON.stringify(body), { status, headers });
};

/** Did another site's page start this? Its cookies would not come along, but
 *  an Access session is the edge's to send, so the request says no by itself. */
function fromAnotherSite(req: Request, requestOrigin: string): boolean {
  const origin = req.headers.get('origin');
  if (origin !== null && origin !== requestOrigin) return true;
  const site = req.headers.get('sec-fetch-site');
  return site === 'cross-site' || site === 'same-site';
}

/**
 * Is a page of this server's own asking, for itself? Not a mock's or an
 * attached app's frame, whose calls the host page relays with a mark; not a
 * widget on another page, which sends a bearer token; not another origin.
 */
export function askedByOwnPage(req: Request, requestOrigin: string): boolean {
  return (
    !req.headers.has(WRITE_VIA_HEADER) &&
    !req.headers.has('authorization') &&
    !fromAnotherSite(req, requestOrigin)
  );
}

/** The page's own address, when it asks to come back to it. */
async function pathAfter(req: Request, hasList: boolean): Promise<string> {
  const body = (await req.json().catch(() => null)) as { page?: unknown; stay?: unknown } | null;
  if (hasList && body?.stay !== true) return '/';
  return sameOriginPath(typeof body?.page === 'string' ? body.page : null);
}

export async function handleSignOut(ctx: SignOutContext, rq: SignOutRequest): Promise<Response> {
  const { req } = rq;
  const { requestOrigin } = ctx.policyFor(req);
  if (fromAnotherSite(req, requestOrigin)) return answer(403, { error: 'same_origin_only' });
  const target = await pathAfter(req, rq.hasList);
  const to = encodeURIComponent(target);

  // Read before anything is ended: afterwards there is no proof to read. The
  // board's own sign-in first, because its people read as the door's too.
  let next: string | null = null;
  if (((await ctx.signInAgainPath?.(req, target)) ?? null) !== null) {
    next = `${SIGNIN_PAGE}?next=${to}`;
  } else if (rq.provenByAccess()) {
    // Access takes an absolute address of one of its own applications, and
    // those are https. The host is the one the host gate admitted.
    const back = `https://${new URL(requestOrigin).host}${target}`;
    next = `${ACCESS_LOGOUT_PATH}?returnTo=${encodeURIComponent(back)}`;
  } else if (ctx.emailCodeSignIn && ctx.sessionIdentityFor(req) !== null) {
    next = `/signin?next=${to}`;
  }

  let cookies: string[];
  try {
    cookies = (await ctx.endSignInSession?.(req)) ?? [];
  } catch (err) {
    console.error('[signin] could not end a session:', err);
    return answer(503, { error: 'sign_out_failed' });
  }
  // Clearing the cookie is the browser half; revoking the session id is what
  // kills a captured copy of the value. Only an id off a VERIFIED cookie
  // reaches the store, so nobody can grow the file with junk. Both names: a
  // browser signed in before `__Host-` may still hold a plain one.
  for (const name of [HOST_SESSION_COOKIE, SESSION_COOKIE]) {
    const held = readCookie(req.headers.get('cookie'), name);
    const claims = verifySession(held, ctx.emailSessionKey());
    if (claims?.sessionId) ctx.sessionRevocations.revoke(claims.sessionId);
  }
  return answer(200, { ok: true, next }, [
    ...clearedSessionCookieHeaders({ secure: ctx.isSecureRequest(req) }),
    ...cookies,
  ]);
}
