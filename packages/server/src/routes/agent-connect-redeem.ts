/**
 * The connect link itself: `/workspaces/<id>/connect/<code>`.
 *
 *   GET   the instructions an agent reads (`agent-connect/connect-markdown.ts`);
 *         spends nothing, so a preview or a second read is harmless
 *   POST  redeem: spend the code, answer a board key for the member's agent
 *
 * Answered ABOVE admission, by the open app (`hono-open-families.ts`), because
 * its caller has nothing else: an agent in Claude Code, possibly in the cloud,
 * with no sign-in and no browser. The code in the path is the whole
 * credential. It is 256 random bits, works once, for 15 minutes, for one
 * person on one board, and the board in the path must be the code's
 * (`agent-connect/connect-codes.ts`). A wrong code is refused with the same
 * page whatever the board, so a guess learns nothing about which boards
 * exist.
 *
 * A request carrying a cookie or an `Authorization` header is refused: the
 * redeemer is a process, and a browser that posts here is a page somebody
 * else wrote, riding the member's sign-in. The cross-origin write gate above
 * the open app has already refused a write from another site's page.
 *
 * The reply's key is a connect grant (`at3`, `auth/agent-grant-token.ts`),
 * which the board-agent door then judges on every request.
 */
import type { ConnectCodes } from '../agent-connect/connect-codes.ts';
import { CONNECT_CODE } from '../agent-connect/connect-codes.ts';
import {
  NEXT_STEP,
  addCommandFor,
  connectMarkdown,
  deadLinkMarkdown,
  serverNameFor,
} from '../agent-connect/connect-markdown.ts';
import type { ConnectService, RedeemError } from '../agent-connect/connect-service.ts';
import { isBrowserRequest } from '../middleware/write-gate.ts';
import { type RouteRow, rowHandlers } from './row-dispatch.ts';

export interface AgentConnectRedeemContext {
  service: ConnectService;
  codes: ConnectCodes;
  /** A board's display name, or null for no such board. */
  boardName: (boardId: string) => string | null;
  /** A person's first name, for the page. */
  personName: (personId: string) => string | null;
  /** The origin this request was served on, as the board's pages see it. */
  requestOrigin: (req: Request) => string;
  j: (status: number, body: unknown) => Response;
}

type Rq = { req: Request; row: RouteRow };

export async function handleAgentConnectRedeemRoute(
  ctx: AgentConnectRedeemContext,
  req: Request,
  row: RouteRow,
): Promise<Response | null> {
  return ROWS(ctx, { req, row });
}

const ROWS = rowHandlers<AgentConnectRedeemContext, Rq, Promise<Response | null>>(
  'agent-connect-redeem.ts',
  { '/workspaces/:ws/connect/:code': answerLink },
);

const NO_STORE = { 'cache-control': 'no-store', 'x-robots-tag': 'noindex' };

function page(req: Request, status: number, markdown: string): Response {
  // A browser shows text/plain; an agent reads markdown either way.
  const html = (req.headers.get('accept') ?? '').includes('text/html');
  return new Response(markdown, {
    status,
    headers: {
      'content-type': `${html ? 'text/plain' : 'text/markdown'}; charset=utf-8`,
      ...NO_STORE,
    },
  });
}

async function answerLink(ctx: AgentConnectRedeemContext, rq: Rq): Promise<Response | null> {
  const { req, row } = rq;
  const method = req.method;
  if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') {
    return ctx.j(405, { error: 'method not allowed' });
  }
  const boardId = row.params.ws ?? '';
  const code = row.params.code ?? '';
  // The board-agent door's own test for a browser (`isBrowserRequest`), plus
  // any credential: a link redeemed from a page or with a session is refused.
  const fromBrowser =
    isBrowserRequest(req.headers) || req.headers.has('cookie') || req.headers.has('authorization');
  if (method === 'POST' && fromBrowser) {
    return refusal(
      ctx,
      403,
      'browser_not_allowed',
      'Paste this link into Claude Code; your agent connects with it, not your browser.',
    );
  }
  const seen = CONNECT_CODE.test(code)
    ? ctx.codes.peek(code)
    : ({ ok: false, error: 'link_unknown' } as const);
  const usable = seen.ok && seen.boardId === boardId;
  if (method !== 'POST') {
    if (!seen.ok) return page(req, 410, deadLinkMarkdown(seen.error));
    if (!usable) return page(req, 410, deadLinkMarkdown('link_unknown'));
    const linkUrl = `${ctx.requestOrigin(req)}/workspaces/${encodeURIComponent(boardId)}/connect/${code}`;
    return page(
      req,
      200,
      connectMarkdown({
        linkUrl,
        boardName: ctx.boardName(boardId) ?? boardId,
        personName: ctx.personName(seen.personId) ?? 'Your person',
        expiresAt: seen.expiresAt,
      }),
    );
  }
  // A code for another board answers as an unknown one, and is not spent.
  if (!usable) return redeemRefusal(ctx, seen.ok ? 'link_unknown' : seen.error);
  const out = ctx.service.redeem(code, boardId);
  if (!out.ok) return redeemRefusal(ctx, out.error);
  const origin = ctx.requestOrigin(req);
  const board = `${origin}/workspaces/${encodeURIComponent(boardId)}`;
  const serverName = serverNameFor(out.boardName, boardId);
  const mcpUrl = `${board}/mcp`;
  return new Response(
    JSON.stringify({
      ok: true,
      board: { id: out.boardId, name: out.boardName },
      agent: { id: out.agentId, name: out.agentName },
      person: out.personName,
      token: out.token,
      expiresAt: out.expiresAt,
      // Without `format=json` this address is the board's own page.
      tasksUrl: `${board}/tasks?format=json`,
      mcp: {
        name: serverName,
        url: mcpUrl,
        headers: { 'X-CW-Agent': out.agentHeader, 'X-CW-Cwd': '/' },
      },
      addCommand: addCommandFor({ serverName, mcpUrl, token: out.token, agentId: out.agentHeader }),
      removeCommand: `claude mcp remove --scope user ${serverName}`,
    }),
    { status: 201, headers: { 'content-type': 'application/json', ...NO_STORE } },
  );
}

function redeemRefusal(ctx: AgentConnectRedeemContext, error: RedeemError): Response {
  const status =
    error === 'not_a_member' || error === 'board_closed'
      ? 403
      : error === 'agent_unavailable'
        ? 500
        : 410;
  return refusal(ctx, status, error, NEXT_STEP[error]);
}

function refusal(
  ctx: AgentConnectRedeemContext,
  status: number,
  error: string,
  message: string,
): Response {
  return ctx.j(status, { error, message });
}
