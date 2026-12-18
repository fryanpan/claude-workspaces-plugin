/**
 * ── The cross-board review routes: one queue over every board ──
 *
 *   GET /api/review-queue        every open item on every live board, top
 *                                project first, each with its size
 *   GET /api/review-wait?since=  per-board wait and in-order share, read off
 *                                the answer ledger (Team Lead's numbers),
 *                                with every answer record it was summed from
 *                                so the same data can be cut another way
 *   GET /api/review-size         the signed-in person's size choice
 *   PUT /api/review-size         change it: `{ size: "easy"|"medium"|"hard" }`
 *   POST /api/review-queue/rank  the plan lead ranks or tags one item, or a
 *                                board's lead ranks one of its own board's:
 *                                `{ agentId, key, rank?: 1..10000 | null,
 *                                goal?: <plan goal id> | "urgent" |
 *                                "not-this-week" | "drop" | null }`;
 *                                `key` is any name the item goes by
 *                                (`review-key.ts`). A 404's `error` says
 *                                why a filed item is off the queue
 *                                (`held`, `task-done`, …) or `not-found`.
 *   GET /review                  the page that walks the queue
 *
 * All of them are about ACROSS boards, which is why none is on the share or
 * member allowlist: a share is a grant over one board, and every answer here
 * is about all of them. A visitor gets 403 before anything is read.
 *
 * One write is a person's own size choice, keyed by the session's
 * identity, so it needs a signed-in session and can change nobody else's.
 * Answers go through each board's own routes, so the write gates are the
 * ones those routes already have; and the project order is read off the plan
 * board's goals, so no verb sets the order of projects.
 *
 * The other write is the plan lead's rank for one item (`review-ranks.ts`).
 * Only the agent seated as the plan board's lead may make it, proven by its
 * own agent token from this machine (`auth/agent-token.ts`); any other
 * caller is refused before the key is looked up. The key must name an open
 * item on any board: the lead sees every board the owner does (the owner,
 * 2026-10-23), so a private or coach-off board takes a rank like any other.
 *
 * Any other board's seated lead may rank its own board's open items, and
 * only those. Its rank is kept apart (`ReviewRanks.setBoard`) and orders that
 * board's own queue; it never moves an item ahead of another board's on Home,
 * and Team Lead's rank on the same item wins there. The key is looked up
 * among the caller's own boards alone, so a key naming another board's item
 * gets the same 403 as a key naming nothing: a board lead learns nothing
 * about a board it does not lead. A board lead may not set a goal tag; the
 * tags are the plan's goals, which are Team Lead's to file against.
 *
 * The goal tag rides the same verb rather than a sibling: the lead places an
 * ask against the week's goals in one decision, rank and goal together, and
 * one route keeps one gate. A call may carry either field or both; a field
 * left out is left as it was.
 *
 * A key may also name a row on a board another server holds, as Home last
 * pulled it (`home-remotes.ts`, `findRemoteRow`). Such a board often still
 * sits here as an archived copy, so a remote row that answers wins over a
 * local `board-retired`; a local open item, or a local item off the queue
 * for any other reason, still wins over it. A rank on a
 * remote row counts only while that board's feed lists the row, so it drops
 * from Home on the pull after the item moves or is answered.
 */
import { parseReviewSize } from '@claude-workspaces/core';
import type { AgentCallerVerdict } from '../auth/agent-token.ts';
import type { CrossReview } from '../cross-review.ts';
import type { RemoteBoardView } from '../home-remotes.ts';
import { reviewWait } from '../review-answer-ledger.ts';
import { findRemoteRow } from '../review-key.ts';
import { type ReviewRanks, parseGoalTag, parseRank } from '../review-ranks.ts';
import type { ReviewSizePrefs } from '../review-size-prefs.ts';
import type { RankReviewItemBody } from './agent-machine-contract.ts';
import { type Sent, sent } from './route-contract.ts';
import { type RouteRow, rowHandlers } from './row-dispatch.ts';

export interface ReviewQueueRoutesContext {
  crossReview: CrossReview;
  /** A board's display name, for the wait report. */
  boardName: (workspaceId: string) => string | undefined;
  sizePrefs: ReviewSizePrefs;
  /** The identity id a live session cookie names, or null. */
  sessionIdentityId: (req: Request) => string | null;
  /** The `/review` page's HTML. */
  renderPage: () => string;
  pageHeaders: Record<string, string>;
  j: (status: number, body: unknown) => Response;
  safeJson: (req: Request) => Promise<Record<string, unknown> | null>;
  ranks: ReviewRanks;
  /** Tells open `/` pages a rank or goal tag moved (`landing-changes.ts`):
   *  a rank is written here and broadcast nowhere. */
  onRanked?: () => void;
  /** Tells one board's open pages its lead ranked one of its items. */
  onBoardRanked?: (workspaceId: string) => void;
  /** Boards another server holds, as Home last pulled them, or none. */
  remoteBoards?: () => readonly RemoteBoardView[];
  /** The plan board's goal ids, in order — what a goal tag may name. */
  planGoalIds: (planWorkspaceId: string) => string[];
  /** A board's seated lead, or undefined: the plan board's, or any other's. */
  leadOf: (workspaceId: string) => string | undefined;
  /** Through the edge, from off this machine, or from a page: refused
   *  before the body is read. */
  refuseNonLocal: (req: Request) => Extract<AgentCallerVerdict, { ok: false }> | null;
  /** The caller proves it is `agentId` (token, loopback, not a browser). */
  authorizeAgent: (req: Request, agentId: string) => AgentCallerVerdict;
}

export interface ReviewQueueRouteRequest {
  req: Request;
  /** The route-table row the router matched. */
  row: RouteRow;
  url: URL;
  /** Truthy for a share or collaboration visitor — refused here. */
  visitor: unknown;
}

/** `since` is epoch milliseconds: absent reads everything, anything but a
 *  non-negative integer is refused rather than coerced. */
export function parseSince(raw: string | null): number | null {
  if (raw === null || raw === '') return 0;
  if (!/^\d{1,16}$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

/** The longest key accepted: a board id, a kind, a doc id and a thread id. */
const MAX_KEY = 512;

/** The largest rank body read: an agent id, a key, a number and a goal. */
const MAX_RANK_BYTES = 4096;

async function rankRoute(
  ctx: ReviewQueueRoutesContext,
  rq: ReviewQueueRouteRequest,
): Promise<Response> {
  const { j } = ctx;
  const { req } = rq;
  if (req.method !== 'POST') return j(405, { error: 'method not allowed' });
  const notLocal = ctx.refuseNonLocal(req);
  if (notLocal) return j(notLocal.status, notLocal.body);
  const length = Number(req.headers.get('content-length') ?? '0');
  if (!Number.isFinite(length) || length > MAX_RANK_BYTES) return j(413, { error: 'too-large' });
  const body = sent<RankReviewItemBody>(await ctx.safeJson(req));
  const agentId = body?.agentId;
  if (typeof agentId !== 'string' || !/^[a-z0-9-]{1,128}$/.test(agentId)) {
    return j(400, { error: 'bad-agent', message: 'agentId is required' });
  }
  const verdict = ctx.authorizeAgent(req, agentId);
  if (!verdict.ok) return j(verdict.status, verdict.body);
  // Who the plan lead is, before any key is looked up: a refused caller
  // learns nothing about which items exist.
  const { planWorkspaceId } = ctx.crossReview.projects();
  const planLead = planWorkspaceId ? ctx.leadOf(planWorkspaceId) : undefined;
  if (planLead !== agentId) {
    return boardLeadRank(ctx, body, agentId);
  }
  // `!== undefined`, not `in`: a JSON body holds no undefined value, so the
  // two agree, and `in` would let a renamed field pass the typecheck.
  const hasRank = body?.rank !== undefined;
  const hasGoal = body?.goal !== undefined;
  if (!hasRank && !hasGoal) {
    return j(400, { error: 'bad-rank', message: 'send a rank, a goal, or both' });
  }
  const rank = hasRank ? parseRank(body?.rank) : null;
  if (rank === undefined) {
    return j(400, {
      error: 'bad-rank',
      message: 'rank is a whole number from 1 to 10000, or null',
    });
  }
  const goalIds = ctx.planGoalIds(planWorkspaceId ?? '');
  const goal = hasGoal ? parseGoalTag(body?.goal, goalIds) : null;
  if (goal === undefined) {
    return j(400, {
      error: 'bad-goal',
      message: `goal is one of the plan board's goal ids (${goalIds.join(', ') || 'none'}), urgent, not-this-week, drop, or null`,
    });
  }
  const key = body?.key;
  if (typeof key !== 'string' || key.length === 0 || key.length > MAX_KEY) {
    return j(400, { error: 'bad-key', message: 'key is the queue key the feed named' });
  }
  const { item, notQueued } = await ctx.crossReview.item(key);
  // A local item off the queue for any reason but its board's retirement
  // keeps its answer: a bare `r-` id a remote also lists cannot take it.
  const remote =
    item || (notQueued && notQueued.reason !== 'board-retired')
      ? undefined
      : findRemoteRow(ctx.remoteBoards?.() ?? [], key);
  if (remote) {
    if (hasRank) ctx.ranks.set(remote.row.key, rank, agentId);
    if (hasGoal) ctx.ranks.setGoal(remote.row.key, goal, agentId);
    ctx.onRanked?.();
    return j(200, {
      key: remote.row.key,
      ...(hasRank ? { rank } : {}),
      ...(hasGoal ? { goal } : {}),
    });
  }
  if (!item && notQueued) {
    return j(404, { error: notQueued.reason, message: notQueued.message });
  }
  if (!item) {
    return j(404, {
      error: 'not-found',
      message:
        'No review item has that key. Send the key a workspace.new_asks line names, the item= value of a Home link, or the r- id of a ticket review item.',
    });
  }
  if (hasRank) ctx.ranks.set(item.key, rank, agentId);
  if (hasGoal) ctx.ranks.setGoal(item.key, goal, agentId);
  ctx.onRanked?.();
  const taskId =
    item.kind === 'task-review' || item.kind === 'task-thread' ? item.taskId : undefined;
  const movedAt = taskId ? ctx.ranks.personMovedAt(item.workspaceId, taskId) : undefined;
  return j(200, {
    key: item.key,
    ...(hasRank ? { rank } : {}),
    ...(hasGoal ? { goal } : {}),
    ...(movedAt !== undefined ? { personMovedAt: movedAt } : {}),
  });
}

/**
 * A board lead's rank on one of its own board's items. The caller has proved
 * it is `agentId` and is not the plan lead. It must lead at least one live
 * board before anything is read, and the key is looked up among the boards
 * it leads alone.
 */
async function boardLeadRank(
  ctx: ReviewQueueRoutesContext,
  body: Sent<RankReviewItemBody> | null,
  agentId: string,
): Promise<Response> {
  const { j } = ctx;
  const leads = (workspaceId: string) => ctx.leadOf(workspaceId) === agentId;
  if (!ctx.crossReview.projects().projects.some((p) => !p.remote && leads(p.workspaceId))) {
    return j(403, {
      error: 'not-a-lead',
      message:
        'Only a board’s lead may rank its review items, and only Team Lead ranks across boards.',
    });
  }
  if (body?.goal !== undefined) {
    return j(403, {
      error: 'goal-is-plan-lead-only',
      message: 'Goal tags are the plan board’s goals; only Team Lead files them. Send rank alone.',
    });
  }
  const rank = parseRank(body?.rank);
  if (body?.rank === undefined || rank === undefined) {
    return j(400, {
      error: 'bad-rank',
      message: 'rank is a whole number from 1 to 10000, or null',
    });
  }
  const key = body?.key;
  if (typeof key !== 'string' || key.length === 0 || key.length > MAX_KEY) {
    return j(400, { error: 'bad-key', message: 'key is the item’s queue key or r- id' });
  }
  const { item, notQueued } = await ctx.crossReview.item(key, leads);
  if (!item && notQueued) return j(404, { error: notQueued.reason, message: notQueued.message });
  if (!item) {
    return j(403, {
      error: 'not-your-board',
      message:
        'No open review item on a board you lead has that key. A board’s lead ranks that board’s items only.',
    });
  }
  ctx.ranks.setBoard(item.key, rank, agentId);
  ctx.onBoardRanked?.(item.workspaceId);
  ctx.onRanked?.();
  return j(200, { key: item.key, rank, board: item.workspaceId });
}

export async function handleReviewQueueRoutes(
  ctx: ReviewQueueRoutesContext,
  rq: ReviewQueueRouteRequest,
): Promise<Response | undefined> {
  return (await ROWS(ctx, rq)) ?? undefined;
}

type Ctx = ReviewQueueRoutesContext;
type Rq = ReviewQueueRouteRequest;

/** Every row refuses a visitor before it reads anything. */
const refusingVisitors =
  (row: (ctx: Ctx, rq: Rq) => Promise<Response>) =>
  (ctx: Ctx, rq: Rq): Promise<Response> =>
    rq.visitor
      ? Promise.resolve(ctx.j(403, { error: 'not available to share visitors' }))
      : row(ctx, rq);

const ROWS = rowHandlers<Ctx, Rq, Promise<Response>>('review-queue.ts', {
  '/api/review-queue': refusingVisitors(async (ctx, rq) =>
    rq.req.method !== 'GET'
      ? ctx.j(405, { error: 'method not allowed' })
      : ctx.j(200, await ctx.crossReview.queue()),
  ),
  '/api/review-queue/rank': refusingVisitors(rankRoute),
  '/api/review-wait': refusingVisitors(reviewWaitRoute),
  '/api/review-size': refusingVisitors(reviewSizeRoute),
  '/review': refusingVisitors(async (ctx, rq) =>
    rq.req.method !== 'GET'
      ? ctx.j(405, { error: 'method not allowed' })
      : new Response(ctx.renderPage(), { headers: ctx.pageHeaders }),
  ),
});

async function reviewSizeRoute(ctx: Ctx, rq: Rq): Promise<Response> {
  const { j } = ctx;
  const { req } = rq;
  const identityId = ctx.sessionIdentityId(req);
  if (req.method === 'GET') {
    return j(200, { size: identityId ? (ctx.sizePrefs.get(identityId) ?? null) : null });
  }
  if (req.method !== 'PUT') return j(405, { error: 'method not allowed' });
  if (!identityId) return j(401, { error: 'not_signed_in' });
  const size = parseReviewSize((await ctx.safeJson(req))?.size);
  if (!size) return j(400, { error: 'size must be easy, medium or hard' });
  ctx.sizePrefs.set(identityId, size);
  return j(200, { size });
}

async function reviewWaitRoute(ctx: Ctx, rq: Rq): Promise<Response> {
  const { crossReview, j } = ctx;
  if (rq.req.method !== 'GET') return j(405, { error: 'method not allowed' });
  const since = parseSince(rq.url.searchParams.get('since'));
  if (since === null) return j(400, { error: 'since must be epoch milliseconds' });
  // The records go out beside the summary. Any question about ordering that
  // this summary does not answer — a different threshold, a per-day cut, the
  // shape of the whole distribution — is answerable from them without the
  // route having to guess the question first (Bryan, 2026-09-15).
  const answers = crossReview.ledger.read(since);
  const boards = reviewWait(answers, (id) => ctx.boardName(id) ?? id);
  return j(200, { since, boards, answers });
}
