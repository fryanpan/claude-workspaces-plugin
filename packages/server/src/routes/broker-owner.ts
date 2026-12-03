/**
 * ── The broker's owner page: sign in to Google, and each verb's switch ──
 *
 *   GET  /broker                        the page (the settings shell)
 *   GET  /broker/status                 whether the Google client and grant
 *                                       are set (yes or no, never a value),
 *                                       every verb's policy, and the boards
 *   GET  /broker/events:stream          `broker.changed`, nameless
 *   POST /broker/google/start           the consent URL to send the page to
 *   GET  /broker/google/callback        where Google sends the owner back;
 *                                       stores the grant, then redirects to
 *                                       the page
 *
 * The owner's alone. A share or collab visitor is refused, and so is any
 * request without a person proof naming the owner. The reads and the start
 * need the server's own page (`sec-fetch-site: same-origin`); the callback
 * is a top-level navigation from Google, so it cannot be same-origin, and is
 * held instead by the one-use state only `start` handed out
 * (`broker/google-signin.ts`). Policies are still written through
 * `PUT /broker/policies/:verb` (`routes/broker.ts`), which nudges this page.
 */
import { BROKER_VERBS } from '../broker/catalog.ts';
import type { BrokerSignin } from '../broker/google-signin.ts';
import type { BrokerPolicyStore } from '../broker/policy-store.ts';
import { type OwnerPageRequest, refuseNonOwnerPage } from './owner-page-gate.ts';

export const BROKER_PAGE = '/broker';
const STATUS = '/broker/status';
const STREAM = '/broker/events:stream';
const START = '/broker/google/start';
export const BROKER_CALLBACK = '/broker/google/callback';

export interface BrokerOwnerContext {
  signin: BrokerSignin;
  policies: BrokerPolicyStore;
  /** Live boards, for the per-verb board list. */
  boards: () => Array<{ id: string; name: string }>;
  page: () => Response;
  stream: () => Response;
  /** Tell an open page to re-read. */
  changed: () => void;
  j: (status: number, body: unknown) => Response;
}

export interface BrokerOwnerRequest extends OwnerPageRequest {
  pathname: string;
  /** A person proof exists, whoever it names. */
  anyoneProven?: () => boolean;
}

const OWNED = new Set([BROKER_PAGE, `${BROKER_PAGE}/`, STATUS, STREAM, START, BROKER_CALLBACK]);

function status(ctx: BrokerOwnerContext): unknown {
  const { policies, tampered } = ctx.policies.read();
  return {
    ...ctx.signin.status(),
    verbs: BROKER_VERBS,
    policies,
    tampered,
    boards: ctx.boards(),
  };
}

const back = (tag: string) =>
  new Response(null, {
    status: 303,
    headers: { location: `${BROKER_PAGE}?google=${tag}`, 'cache-control': 'no-store' },
  });

export async function handleBrokerOwnerRoutes(
  ctx: BrokerOwnerContext,
  rq: BrokerOwnerRequest,
): Promise<Response | null> {
  const { pathname, req } = rq;
  if (!OWNED.has(pathname)) return null;
  const { j } = ctx;
  if (rq.visitor) return j(403, { error: 'not available to share visitors' });
  const method = req.method.toUpperCase();

  if (pathname === BROKER_PAGE || pathname === `${BROKER_PAGE}/`) {
    if (method !== 'GET') return j(405, { error: 'method not allowed' });
    // The shell is markup only, as `/access` is: a browser not signed in
    // yet gets it and is told by the status read's 403.
    if (rq.anyoneProven?.() && !rq.ownerProven()) {
      return j(403, { error: 'owner-only', message: 'Only the owner can see this page.' });
    }
    return ctx.page();
  }

  if (pathname === BROKER_CALLBACK) {
    if (method !== 'GET') return j(405, { error: 'method not allowed' });
    if (!rq.ownerProven()) {
      return j(403, { error: 'owner-proof-required', message: 'Sign in as the owner first.' });
    }
    const q = new URL(req.url).searchParams;
    const done = await ctx.signin.finish({
      code: q.get('code'),
      state: q.get('state'),
      error: q.get('error'),
    });
    if (done.ok) ctx.changed();
    return back(done.ok ? 'connected' : done.error);
  }

  if (pathname === START) {
    if (method !== 'POST') return j(405, { error: 'method not allowed' });
    const denied = refuseNonOwnerPage(j, rq, 'sign the broker in to Google');
    if (denied) return denied;
    const origin = rq.requestOrigin();
    if (!origin) return j(400, { error: 'no-origin' });
    const started = ctx.signin.start(`${origin}${BROKER_CALLBACK}`);
    return started.ok ? j(200, { url: started.url }) : j(409, { error: started.error });
  }

  if (method !== 'GET') return j(405, { error: 'method not allowed' });
  const denied = refuseNonOwnerPage(j, rq, 'see the broker settings');
  if (denied) return denied;
  return pathname === STREAM ? ctx.stream() : j(200, status(ctx));
}
