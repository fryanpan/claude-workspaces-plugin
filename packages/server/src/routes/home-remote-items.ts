/**
 * ── One review item another server holds, opened and answered on Home ──
 *
 *   GET  /api/home-remote-item?key=   the item as Home holds it
 *   POST /api/home-remote-item/answer the owner's answer: `{key, since, text}`,
 *                                     or `{key, since, optionId}` for a tap
 *
 * The read calls nobody: it answers from the feed Home already pulled
 * (`home-remotes.ts`), so an item opens at once however slow its own server
 * is. Like Home itself it is refused to a visitor, and Home is where the same
 * rows are already drawn.
 *
 * THE ANSWER IS THE OWNER'S ALONE. It is signed with a key only this server
 * holds and recorded on the other server as the owner's, so it is accepted
 * only with the owner's proof (`share/owner-proof.ts`): their Access email or
 * session cookie, from this server's own page. A visitor, a member and any
 * caller holding an agent's token are refused, and so is a bare request from
 * this machine, which every agent here can make.
 *
 * The key must be a row Home holds now, spelled exactly, and the row must
 * take words. A secret, a grant or an access change is refused here before
 * anything is signed, whatever the other server said of it.
 *
 * None of this touches a local task or thread: a remote key is looked up in
 * the remote rows and nowhere else.
 */
import type { HomeRemoteItem } from '@claude-workspaces/core';
import { MAX_ANSWER_TEXT } from '../auth/home-answer-signature.ts';
import type { HomeFeedRow } from '../home-feed.ts';
import type { RemoteAnswerResult } from '../home-remote-answers.ts';
import type { HomeRemotes, RemoteBoardView } from '../home-remotes.ts';
import type { IdentityRecord } from '../identities.ts';
import { ownerProof } from '../share/owner-proof.ts';
import { readBounded } from './home-feed.ts';
import { type RouteRow, rowHandlers } from './row-dispatch.ts';

export interface HomeRemoteItemsContext {
  /** Null on a server that pulls no other board. */
  remotes: Pick<HomeRemotes, 'boards' | 'canAnswer' | 'unconfirmed' | 'answer'> | null;
  j: (status: number, body: unknown) => Response;
}

export interface HomeRemoteItemsRequest {
  req: Request;
  row: RouteRow;
  url: URL;
  /** Truthy for a share or collaboration visitor, a member among them. */
  visitor: unknown;
  /** Truthy when the request carries a board agent's token. */
  boardAgent?: unknown;
  provenIdentityFor: () => IdentityRecord | null;
  requestOrigin: () => string;
}

/** The text at its longest, escaped, with the key. */
const MAX_BODY_BYTES = 130_000;
const MAX_KEY = 512;

/** The row with exactly this key, on a board whose id the key starts with: a
 *  server names items on its own boards and on nobody else's. */
export function remoteItem(
  boards: readonly RemoteBoardView[],
  key: string,
): { board: RemoteBoardView; row: HomeFeedRow } | undefined {
  for (const board of boards) {
    if (!key.startsWith(`${board.boardId}:`)) continue;
    const row = board.rows.find((r) => r.key === key);
    if (row) return { board, row };
  }
  return undefined;
}

/** Where the row opens on its own board. The address comes from this
 *  server's configuration, the path from the checked feed. */
const boardLink = (board: RemoteBoardView, href: string): string =>
  `${board.linkBase ?? ''}${href}`;

type Remotes = NonNullable<HomeRemoteItemsContext['remotes']>;

function viewOf(remotes: Remotes, board: RemoteBoardView, row: HomeFeedRow): HomeRemoteItem {
  return {
    key: row.key,
    kind: row.kind,
    board: board.boardName,
    title: row.title,
    ask: row.ask,
    askedBy: row.askedBy,
    since: row.since,
    ...(row.href ? { href: boardLink(board, row.href) } : {}),
    ...(row.content ? { content: row.content } : {}),
    reached: board.reached === true,
    answering: !row.content?.answerable
      ? 'on-its-board'
      : !remotes.canAnswer(board.boardId)
        ? 'no-key'
        : remotes.unconfirmed(row.key)
          ? 'unconfirmed'
          : 'here',
  };
}

const STATUS: Record<Exclude<RemoteAnswerResult, { ok: true }>['reason'], number> = {
  'no-key': 409,
  busy: 409,
  answered: 409,
  closed: 409,
  changed: 409,
  'not-sent': 502,
  unconfirmed: 504,
};

async function answerRoute(
  ctx: HomeRemoteItemsContext,
  rq: HomeRemoteItemsRequest,
): Promise<Response> {
  const { j, remotes } = ctx;
  const { req } = rq;
  if (req.method !== 'POST') return j(405, { error: 'method not allowed' });
  if (rq.boardAgent) return j(403, { error: 'owner-proof-required' });
  const proof = ownerProof(req, rq.provenIdentityFor, rq.requestOrigin);
  if (!proof.ok) return j(proof.status, { error: proof.error });
  const raw = await readBounded(req, MAX_BODY_BYTES);
  if (raw === null) return j(413, { error: 'too-large' });
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object') throw new Error('not an object');
    body = parsed as Record<string, unknown>;
  } catch {
    return j(400, { error: 'bad-json' });
  }
  const { key, since, optionId } = body;
  if (typeof key !== 'string' || key === '' || key.length > MAX_KEY) {
    return j(400, { error: 'bad-key' });
  }
  const found = remotes ? remoteItem(remotes.boards(), key) : undefined;
  if (!remotes || !found) return j(404, { error: 'not-found' });
  const { board, row } = found;
  const { content } = row;
  const worded = content?.shape !== 'secret' && content?.shape !== 'grant';
  if (!content?.answerable || !worded) return j(403, { error: 'on-its-board' });
  if (since !== row.since) return j(409, { error: 'changed' });
  let text: string;
  if (optionId !== undefined) {
    // A tap is recorded as the option's own words, read from the row and not
    // from the page.
    const option = content.options?.find((o) => o.id === optionId);
    if (!option) return j(409, { error: 'changed' });
    text = option.label;
  } else {
    if (typeof body.text !== 'string') return j(400, { error: 'bad-text' });
    text = body.text.trim();
    if (text === '' || text.length > MAX_ANSWER_TEXT) return j(400, { error: 'bad-text' });
  }
  const result = await remotes.answer(board.boardId, {
    key,
    since: row.since,
    text,
    ...(typeof optionId === 'string' ? { optionId } : {}),
  });
  return result.ok
    ? j(200, { recorded: result.recorded, open: result.open })
    : j(STATUS[result.reason], { error: result.reason });
}

type Row = (
  ctx: HomeRemoteItemsContext,
  rq: HomeRemoteItemsRequest,
) => Promise<Response> | Response;

const refusingVisitors =
  (row: Row) =>
  async (ctx: HomeRemoteItemsContext, rq: HomeRemoteItemsRequest): Promise<Response> =>
    rq.visitor ? ctx.j(403, { error: 'not available to share visitors' }) : row(ctx, rq);

const ROWS = rowHandlers<HomeRemoteItemsContext, HomeRemoteItemsRequest, Promise<Response>>(
  'home-remote-items.ts',
  {
    '/api/home-remote-item': refusingVisitors(({ remotes, j }, { req, url }) => {
      if (req.method !== 'GET') return j(405, { error: 'method not allowed' });
      const found = remotes
        ? remoteItem(remotes.boards(), url.searchParams.get('key') ?? '')
        : undefined;
      if (!remotes || !found) return j(404, { error: 'not-found' });
      return j(200, viewOf(remotes, found.board, found.row));
    }),
    '/api/home-remote-item/answer': refusingVisitors(answerRoute),
  },
);

export async function handleHomeRemoteItemsRoutes(
  ctx: HomeRemoteItemsContext,
  rq: HomeRemoteItemsRequest,
): Promise<Response | undefined> {
  return (await ROWS(ctx, rq)) ?? undefined;
}
