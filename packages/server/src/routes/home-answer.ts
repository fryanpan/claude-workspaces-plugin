/**
 * ── The owner's answer, given on Home on another machine ──
 *
 *   POST /workspaces/:ws/home-feed/answer   one signed answer to one open
 *                                           review item on this board
 *
 * A project server answers this; the owner's Home is the only caller
 * (`home-remote-answers.ts`). It sits beside the feed it answers from, and
 * like the feed it is tried above admission, because the request carries no
 * person: the signature does.
 *
 * The order of the checks:
 *
 *  1. the external-access master switch, as for the feed;
 *  2. `CW_HOME_ANSWER_PUBLIC_KEY`, the owner's email and this server's own
 *     public address are all configured, or the route is a 404;
 *  3. the caller may read the feed at all (`homeFeedCallerAllowed`). An agent
 *     holding a board token passes this one, so it proves nothing more;
 *  4. the signature: made with the private key the owner's server holds, for
 *     this server's own origin and this board, under a minute old, and never
 *     used before (`auth/home-answer-signature.ts`). This is what an agent
 *     cannot produce;
 *  5. the item is open on this board's queue now, and takes an answer in
 *     words: never a secret, a grant, an access change or a held merge.
 *
 * What passes is recorded by the same handlers a press on the board itself
 * reaches, as the board's owner (`home-answer-record.ts`), and nothing else
 * is written. Every failure of 3 and 4 gets one answer, `403 forbidden`.
 */
import type { KeyObject } from 'node:crypto';
import {
  type HomeAnswerClaims,
  HomeAnswerNonces,
  MAX_ANSWER_BYTES,
  parseAnswerPublicKey,
  verifyHomeAnswer,
} from '../auth/home-answer-signature.ts';
import type { CrossReviewItem } from '../cross-review-queue.ts';
import type { CrossReview } from '../cross-review.ts';
import { tracked } from '../held-sizes.ts';
import { takesWords } from '../home-feed-item.ts';
import type { Recorded } from '../home-remote-answers.ts';
import {
  type HomeFeedRoutesContext,
  homeFeedCallerAllowed,
  readBounded,
  refuseWhileExternalAccessOff,
} from './home-feed.ts';
import { type RouteRow, rowHandlers } from './row-dispatch.ts';

export interface HomeAnswerRoutesContext {
  /** The feed's own caller check, master switch and board lookup. */
  caller: HomeFeedRoutesContext;
  /** The public half of the owner's key for this server, or undefined. */
  publicKey: KeyObject | undefined;
  /** This server's own public origin, from its configuration. */
  origin: string | undefined;
  nonces: HomeAnswerNonces;
  crossReview: Pick<CrossReview, 'item'>;
  /** Record `claims` as the board's owner. Undefined when no owner is
   *  configured; null when the item's own route turned the answer away. */
  record:
    | ((item: CrossReviewItem, claims: HomeAnswerClaims) => Promise<Recorded | null>)
    | undefined;
  j: (status: number, body: unknown) => Response;
}

/** The context from the server's configuration. A public key or an address
 *  that does not parse is logged and treated as absent: the route is a 404. */
export function homeAnswerContext(
  config: {
    publicKey: string | undefined;
    publicBaseUrl: string | undefined;
    startedAt: number | undefined;
  },
  deps: Pick<HomeAnswerRoutesContext, 'caller' | 'crossReview' | 'j'> & {
    recordFor: (origin: string) => HomeAnswerRoutesContext['record'];
  },
): HomeAnswerRoutesContext {
  const publicKey = config.publicKey ? parseAnswerPublicKey(config.publicKey) : null;
  if (config.publicKey && !publicKey) {
    console.error('[home-answer] CW_HOME_ANSWER_PUBLIC_KEY is not an Ed25519 public key; ignored.');
  }
  const origin =
    config.publicBaseUrl && URL.canParse(config.publicBaseUrl)
      ? new URL(config.publicBaseUrl).origin
      : undefined;
  if (publicKey && !origin) {
    console.error('[home-answer] CW_PUBLIC_BASE_URL is not set; answers from Home are refused.');
  }
  const { recordFor, ...rest } = deps;
  return {
    ...rest,
    publicKey: publicKey ?? undefined,
    origin,
    nonces: new HomeAnswerNonces(config.startedAt ?? Date.now()),
    record: origin ? recordFor(origin) : undefined,
  };
}

interface HomeAnswerRequest {
  req: Request;
  row: RouteRow;
}

/** Answers to one item run one at a time, so two that arrive together cannot
 *  both find it open. */
const turns = tracked('routes/home-answer.turns', new Map<string, Promise<unknown>>());

async function inTurn<T>(key: string, run: () => Promise<T>): Promise<T> {
  const before = turns.get(key) ?? Promise.resolve();
  const mine = before.then(run, run);
  const settled = mine.catch(() => {});
  turns.set(key, settled);
  try {
    return await mine;
  } finally {
    if (turns.get(key) === settled) turns.delete(key);
  }
}

export async function handleHomeAnswerRoute(
  ctx: HomeAnswerRoutesContext,
  req: Request,
  row: RouteRow,
): Promise<Response | null> {
  const shut = refuseWhileExternalAccessOff(ctx.caller, req);
  if (shut) return shut;
  return ROWS(ctx, { req, row });
}

const ROWS = rowHandlers<HomeAnswerRoutesContext, HomeAnswerRequest, Promise<Response>>(
  'home-answer.ts',
  { '/workspaces/:ws/home-feed/answer': answerRoute },
);

async function answerRoute(
  ctx: HomeAnswerRoutesContext,
  { req, row }: HomeAnswerRequest,
): Promise<Response> {
  const { j, publicKey, origin, record } = ctx;
  const boardId = row.params.ws ?? '';
  if (!publicKey || !origin || !record || ctx.caller.boardName(boardId) === undefined) {
    return j(404, { error: 'not_found' });
  }
  if (req.method !== 'POST') return j(405, { error: 'method-not-allowed' });
  if (!(await homeFeedCallerAllowed(ctx.caller, req, boardId))) {
    return j(403, { error: 'forbidden' });
  }
  const raw = await readBounded(req, MAX_ANSWER_BYTES);
  if (raw === null) return j(413, { error: 'too_large' });
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return j(400, { error: 'bad_json' });
  }
  const signed = verifyHomeAnswer(body, { key: publicKey, origin, boardId, nonces: ctx.nonces });
  if (!signed.ok) {
    console.error(`[home-answer] ${boardId}: refused (${signed.reason}).`);
    return j(403, { error: 'forbidden' });
  }
  const { claims } = signed;
  return inTurn(claims.key, async () => {
    const found = await openItem(ctx, boardId, claims.key);
    if (!found.item) return j(409, { error: found.gone });
    const { item } = found;
    if (!takesWords(item)) return j(403, { error: 'answered-on-its-board' });
    // A newer question on the same thread has the same key.
    if (item.since !== claims.since) return j(409, { error: 'changed' });
    if (claims.optionId !== undefined) {
      // The owner tapped what Home showed. An option reworded since then is
      // not the one they chose.
      const option = item.review?.options?.find((o) => o.id === claims.optionId);
      if (option?.label !== claims.text) return j(409, { error: 'changed' });
    }
    const recorded = await record(item, claims);
    if (recorded === null) return j(422, { error: 'not-recorded' });
    const after = await openItem(ctx, boardId, claims.key);
    return j(200, { recorded, open: after.item !== undefined });
  });
}

/** The item open on this board under exactly this key, or why it is not. */
async function openItem(
  ctx: HomeAnswerRoutesContext,
  boardId: string,
  key: string,
): Promise<{ item: CrossReviewItem } | { item?: undefined; gone: 'answered' | 'closed' }> {
  const { item, notQueued } = await ctx.crossReview.item(key, (ws) => ws === boardId);
  // `item` takes looser names than the feed's; an answer needs its own key.
  if (item && item.key === key && item.workspaceId === boardId) return { item };
  return { gone: notQueued?.reason === 'answered' ? 'answered' : 'closed' };
}
