/**
 * ── The Mac's end of a board's GitHub proxy ──
 *
 *   GET  /workspaces/:ws/git-proxy/next?working=<id>,<id>  the next job, as
 *                                             `{ job }`; 204 after 25s with none
 *   GET  /workspaces/:ws/git-proxy/jobs/:id/bundle   the lead's bundle, for a push
 *   POST /workspaces/:ws/git-proxy/jobs/:id/bundle   a fetch's bundle, for the lead
 *   POST /workspaces/:ws/git-proxy/jobs/:id/result   any other answer, as JSON
 *
 * The caller is the git relay on the Mac (`git-relay/`), which dials out and
 * holds one long poll open per board. `git-push/proxy-link.ts` says how a
 * job travels. No GitHub credential crosses these routes in either direction.
 *
 * Two checks, in this order, as `github-hub.ts` has them:
 *
 *  - the caller: no cookie and no browser; then a loopback peer, or through
 *    the tunnel the Access stamp of the service token the Mac calls out with
 *    (`homeFeedCallerAllowed`). Under `CW_SIGNIN=better-auth` no Access
 *    application is in front, so there is no stamp to ask for and the key
 *    below is the whole proof.
 *  - the board's relay key, whose SHA-256 is in the server's `git-push.json`
 *    (`git-push/policy.ts` `isProxyKey`). It is asked of a loopback caller
 *    too: on a project machine the lead's own user reaches loopback, and
 *    could otherwise answer its own jobs.
 *
 * Answered ABOVE request admission, for the home feed's reason: the request
 * names nobody. So these routes ask the external-access switch themselves.
 */
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { readJson, saveBody } from '../git-push/body-file.ts';
import { isBranchName, isProxyKey } from '../git-push/policy.ts';
import {
  FETCH_BRANCH_HEADER,
  FETCH_SHA_HEADER,
  JOB_ID,
  MAX_FETCH_BYTES,
  SHA,
  parseFetchAnswer,
  parsePushAnswer,
} from '../git-push/proxy-jobs.ts';
import type { ProxyLink } from '../git-push/proxy-link.ts';
import { isBrowserRequest } from '../middleware/write-gate.ts';
import {
  type HomeFeedRoutesContext,
  homeFeedCallerAllowed,
  refuseWhileExternalAccessOff,
} from './home-feed.ts';
import { type RouteRow, rowHandlers } from './row-dispatch.ts';

const BOARD_ID = /^[A-Za-z0-9_-]{1,64}$/;
const NEXT_PATH = /^\/workspaces\/[^/]+\/git-proxy\/next$/;

/** A request held open on purpose, which the slow-request log leaves out. */
export function isProxyPoll(pathname: string): boolean {
  return NEXT_PATH.test(pathname);
}

export interface GitProxyLinkRoutesContext {
  dataDir: string;
  proxy: ProxyLink;
  boardExists: (boardId: string) => boolean;
  /** The home feed's caller check, which these routes share. */
  caller: Pick<
    HomeFeedRoutesContext,
    'verifier' | 'clientId' | 'peerAddress' | 'accessInFront' | 'externalAccessOpen' | 'j'
  >;
  j: (status: number, body: unknown) => Response;
}

interface Rq {
  req: Request;
  row: RouteRow;
}

export async function handleGitProxyLinkRoute(
  ctx: GitProxyLinkRoutesContext,
  req: Request,
  row: RouteRow,
): Promise<Response | null> {
  const boardId = row.params.ws ?? '';
  if (!BOARD_ID.test(boardId)) return null;
  const { j } = ctx;
  const shut = refuseWhileExternalAccessOff(ctx.caller, req);
  if (shut) return shut;
  if (req.headers.has('cookie') || isBrowserRequest(req.headers)) {
    return j(403, { error: 'forbidden' });
  }
  const noAccess = req.headers.has('cf-ray') && ctx.caller.accessInFront?.() === false;
  if (!noAccess && !(await homeFeedCallerAllowed(ctx.caller, req))) {
    return j(403, { error: 'forbidden' });
  }
  // Key before board: a caller without this board's key learns nothing, not
  // even whether a board of that id is held here.
  const key = /^Bearer ([A-Za-z0-9_-]{20,128})$/.exec(req.headers.get('authorization') ?? '')?.[1];
  if (!isProxyKey(ctx.dataDir, boardId, key ?? null))
    return j(401, { error: 'relay_key_required' });
  if (!ctx.boardExists(boardId)) return j(404, { error: 'not_found' });
  return ROWS(ctx, { req, row });
}

const ROWS = rowHandlers<GitProxyLinkRoutesContext, Rq, Promise<Response>>('git-proxy-link.ts', {
  '/workspaces/:ws/git-proxy/next': next,
  '/workspaces/:ws/git-proxy/jobs/:id/bundle': bundle,
  '/workspaces/:ws/git-proxy/jobs/:id/result': result,
});

async function next(ctx: GitProxyLinkRoutesContext, { req, row }: Rq): Promise<Response> {
  if (req.method !== 'GET') return ctx.j(405, { error: 'method-not-allowed' });
  const named = new URL(req.url).searchParams.get('working') ?? '';
  const working = new Set(named.split(',').filter((id) => JOB_ID.test(id)));
  const job = await ctx.proxy.next(row.params.ws ?? '', working, req.signal);
  return job ? ctx.j(200, { job }) : new Response(null, { status: 204 });
}

async function bundle(ctx: GitProxyLinkRoutesContext, { req, row }: Rq): Promise<Response> {
  const { j } = ctx;
  const { ws = '', id = '' } = row.params;
  const job = ctx.proxy.jobOf(ws, id);
  if (req.method === 'GET') {
    const path = ctx.proxy.bundleOf(ws, id);
    return path ? new Response(Bun.file(path)) : j(404, { error: 'no_such_job' });
  }
  if (req.method !== 'POST') return j(405, { error: 'method-not-allowed' });
  if (job?.kind !== 'fetch') return j(404, { error: 'no_such_job' });
  const sha = req.headers.get(FETCH_SHA_HEADER) ?? '';
  const branch = req.headers.get(FETCH_BRANCH_HEADER) ?? '';
  if (!SHA.test(sha) || !isBranchName(branch)) return j(400, { error: 'bad_fetch_headers' });
  const dir = join(ctx.dataDir, 'git-push', 'fetched');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // `id` is a job this board is waiting on, so it is a JOB_ID this server made.
  const path = join(dir, `${id}.bundle`);
  let handed = false;
  try {
    const size = await saveBody(req.body, path, MAX_FETCH_BYTES);
    if (size === 'too-large') return j(413, { error: 'bundle_too_large' });
    if (size === 0) return j(400, { error: 'empty_bundle' });
    handed = ctx.proxy.settle(ws, id, { ok: true, upToDate: false, path, sha, branch });
    return handed ? j(200, { ok: true }) : j(404, { error: 'no_such_job' });
  } finally {
    // The lead's request owns the file once it is handed over.
    if (!handed) rmSync(path, { force: true });
  }
}

/** Larger than any verdict: ten subjects, ten paths and two short texts. */
const MAX_RESULT_BYTES = 64 * 1024;

async function result(ctx: GitProxyLinkRoutesContext, { req, row }: Rq): Promise<Response> {
  const { j } = ctx;
  const { ws = '', id = '' } = row.params;
  if (req.method !== 'POST') return j(405, { error: 'method-not-allowed' });
  const job = ctx.proxy.jobOf(ws, id);
  if (!job) return j(404, { error: 'no_such_job' });
  const raw = await readJson(req.body, MAX_RESULT_BYTES);
  const answer = job.kind === 'push' ? parsePushAnswer(raw) : parseFetchAnswer(raw);
  if (!answer) return j(400, { error: 'bad_result' });
  return ctx.proxy.settle(ws, id, answer) ? j(200, { ok: true }) : j(404, { error: 'no_such_job' });
}
