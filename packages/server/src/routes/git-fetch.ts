/**
 * A lead's fetch through the GitHub proxy on the Mac (`git-push/proxy-link.ts`).
 *
 *   GET /workspaces/<board>/git/fetch?repo=<owner/name>[&branch=<name>][&have=<sha>,<sha>]
 *        200: a git bundle carrying one ref, `refs/heads/<branch>`, with
 *             `x-cw-sha` and `x-cw-branch` naming what it holds
 *        204: the lead's `have` already includes the tip; the same two headers
 *
 * `branch` absent is the repo's default branch. `have` names commits the lead
 * holds, so the bundle carries only what is new. One branch per request: a
 * bundle leaves out a ref whose tip is in `have`, and a lead asking for
 * several could not tell that from a branch that is gone.
 *
 * Who may call is the push's rule (`git-push.ts`): a request on THIS board's
 * own socket. The Mac decides whether the board may read the repo.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import type { FeatureRequest } from '../feature-module.ts';
import { isBranchName, isRepoName, proxyKeyHash } from '../git-push/policy.ts';
import { FETCH_BRANCH_HEADER, FETCH_SHA_HEADER, MAX_HAVE, SHA } from '../git-push/proxy-jobs.ts';
import { type ProxyAnswer, ProxyGone, type ProxyLink } from '../git-push/proxy-link.ts';
import { callerOf } from './git-push.ts';

export interface GitFetchRoutesContext {
  dataDir: string;
  proxy: ProxyLink;
  boardExists: (boardId: string) => boolean;
  boardOfSocket: (req: Request) => string | null;
  j: (status: number, body: unknown) => Response;
}

const FETCH_PATH = /^\/workspaces\/([A-Za-z0-9_-]{1,64})\/git\/fetch$/;

export async function handleGitFetchRoute(
  ctx: GitFetchRoutesContext,
  rq: FeatureRequest,
): Promise<Response | null> {
  const { req, pathname } = rq;
  const boardId = FETCH_PATH.exec(pathname)?.[1];
  if (!boardId) return null;
  const { j } = ctx;
  if (req.method.toUpperCase() !== 'GET') return j(405, { error: 'method-not-allowed' });
  const caller = callerOf(ctx, req, boardId);
  if (!caller.ok) return j(403, { error: caller.error, message: caller.message });
  if (!ctx.boardExists(boardId)) return j(404, { error: 'not-found' });

  const q = new URL(req.url).searchParams;
  const repo = q.get('repo') ?? '';
  const branch = q.get('branch');
  const have = (q.get('have') ?? '').split(',').filter(Boolean);
  if (!isRepoName(repo)) return j(400, { error: 'repo must be owner/name' });
  if (branch !== null && !isBranchName(branch))
    return j(400, { error: 'branch is not a branch name git accepts' });
  if (have.length > MAX_HAVE || !have.every((h) => SHA.test(h)))
    return j(400, { error: `have must be at most ${MAX_HAVE} full commit shas` });
  if (!proxyKeyHash(ctx.dataDir, boardId)) {
    return j(403, {
      error: 'no-proxy',
      message: 'this board has no GitHub proxy, so its server fetches nothing',
    });
  }

  let answer: ProxyAnswer;
  try {
    answer = await ctx.proxy.request(boardId, {
      id: randomBytes(12).toString('hex'),
      kind: 'fetch',
      repo,
      have,
      ...(branch ? { branch } : {}),
    });
  } catch (err) {
    if (!(err instanceof ProxyGone)) throw err;
    return j(503, {
      error: 'proxy-offline',
      message: 'the Mac that reaches GitHub is not connected; ask again later',
    });
  }
  if (!answer.ok) return j(answer.status, { error: answer.error, message: answer.message });
  if ('needsApproval' in answer) throw new Error('a push verdict answered a fetch');
  const headers = { [FETCH_SHA_HEADER]: answer.sha, [FETCH_BRANCH_HEADER]: answer.branch };
  if (answer.upToDate) return new Response(null, { status: 204, headers });
  try {
    // Read whole so the file can go now: at most MAX_FETCH_BYTES, one lead.
    return new Response(readFileSync(answer.path), {
      headers: { ...headers, 'content-type': 'application/x-git-bundle' },
    });
  } finally {
    rmSync(answer.path, { force: true });
  }
}
