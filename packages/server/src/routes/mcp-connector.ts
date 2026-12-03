/**
 * `/mcp` — the hosted MCP connector, for Claude Code sessions on this machine.
 *
 * What answers is connector/host.ts. This module decides only the path and who
 * may reach it, and the answer to the second is: an agent process on this
 * machine, and nothing else.
 *
 * The endpoint is every agent-only door at once. Through it a caller reads
 * the event stream of whatever agent its headers name and calls every tool as
 * that agent, so it takes the refusals those doors take — never through the
 * edge, never from off this machine, never from a page — in the same function
 * (`refuseNonLocalAgentCaller`), so a check added there reaches this door too.
 * A share visitor is refused before any of them, as the agent stream refuses
 * one: nothing here is scoped to a board.
 *
 * And it asks for the agent token those doors ask for, through the same
 * `authorizeAgentCaller`. A loopback caller can no longer mint a token for any
 * agent — the mint checks which session holds the socket
 * (auth/agent-caller.ts) — so the token is what proves a caller is the agent
 * it names, here as on `/events/agent/<id>`. Unlike those doors it has no
 * deprecation window: a request naming a named agent without that agent's
 * token is refused whether or not `CW_REQUIRE_AGENT_TOKEN` is on. The window
 * exists for bundles that predate the token, and no such bundle ever spoke
 * to this door — its one client is the relay (packages/plugin/relay/), which
 * mints before it initializes (`GET /api/agent-token`, routes/agent-identity.ts).
 * The agent checked is every one the request
 * could act as: the one its headers name, and the one its `Mcp-Session-Id`
 * was opened as, so a session id cannot carry a caller into someone else's
 * session. The shared unnamed identity has no token and needs none: it is
 * keyed per session, so it reaches nobody else's feed.
 *
 * The connector it hosts mints in-process for every REST call it makes on the
 * agent's behalf, so those routes are gated exactly as they were for the stdio
 * child.
 *
 * ON A BOARD'S SOCKET (board-sockets.ts) the answer is different, because the
 * proof is. The socket is mode 600 in a folder only this user may enter, so
 * the caller is a process of this user on this machine; and a walled lead's
 * profile lets it connect to its own board's socket and no other, so the
 * socket names the board. The admission door has already held the request
 * to that board (middleware/board-socket-door.ts). So no agent token is
 * asked for — the lead has none, and cannot mint one through the wall — and
 * the session the host opens is held to the socket's board: its REST calls
 * carry a board token the server keeps (connector/board-token-lease.ts), and
 * its pushes come only from that board. The agent its headers name is a
 * claim, as it always was, and on a socket that claim reaches one board.
 *
 * WITH A BOARD AGENT TOKEN (`at2`), a remote agent's relay through the tunnel
 * (Access admitted its service token; `middleware/board-agent-door.ts` admitted
 * the token and its scope names this path). The token is the proof, so no
 * agent token is asked for — one can only be minted on this machine's
 * loopback. The session is opened as the board socket's is, held to the
 * token's board, and two things more: its headers must name the token's own
 * agent (connector/identity.ts), and its REST calls carry the token the
 * caller presented, so they reach what that token reaches and nothing a lead
 * may. A stream it holds is hung up at the next frame once the token stops
 * verifying or its board closes to outside visitors, as revoking a token
 * hangs up every other stream it opened.
 */
import { authorizeAgentCaller, refuseNonLocalAgentCaller } from '../auth/agent-token.ts';
import { type BoardAgentClaims, boardAgentBearerOf } from '../auth/board-agent-token.ts';
import type { ConnectorHost } from '../connector/host.ts';
import { readIdentityHeaders, resolveIdentity } from '../connector/identity.ts';
import { DOOR_NEXT_STEP } from '../middleware/board-agent-door.ts';
import { type RouteRow, rowHandlers } from './row-dispatch.ts';

export interface McpConnectorRouteContext {
  host: ConnectorHost;
  j: (status: number, body: unknown) => Response;
  /** The request's SOCKET address, never a header. */
  requestAddress: (req: Request) => string | undefined;
  /** The key the `at1` agent bearer verifies under. See auth/agent-token.ts. */
  agentTokenKey: () => string;
  /** The board whose socket the request arrived on, or null. */
  boardOfSocket: (req: Request) => string | null;
  /** Keep the newest value presented for a board agent token, for its
   *  hosted session's REST calls (connector/session-factory.ts). */
  presentBoardToken: (tokenId: string, bearer: string) => void;
  /** Whether a token still admits its holder to its board: it verifies, and
   *  the board (and, through the tunnel, the master switch) is open. */
  boardAgentLive: (bearer: string, boardId: string, viaTunnel: boolean) => boolean;
}

export const MCP_CONNECTOR_PATH = '/mcp';

/**
 * Every named agent this request could act as. Headers the host will refuse
 * name nobody here; the host answers them with its own 400.
 */
function agentsNamedBy(host: ConnectorHost, req: Request): Set<string> {
  const ids = new Set<string>();
  const sid = req.headers.get('mcp-session-id');
  const live = sid ? host.sessionIdentity(sid) : undefined;
  if (live && !live.shared) ids.add(live.author.id);
  const read = readIdentityHeaders(req.headers);
  const resolved = read.ok ? resolveIdentity(read.headers, sid ?? '') : null;
  if (resolved?.ok && !resolved.identity.shared) ids.add(resolved.identity.author.id);
  return ids;
}

/** What only this request knows; `row` is the route-table row the router matched. */
export interface McpConnectorRouteRequest {
  req: Request;
  row: RouteRow;
  visitor: unknown;
  /** The board agent token the admission door admitted, or null. */
  boardAgent?: BoardAgentClaims | null;
}

export async function handleMcpConnectorRoute(
  ctx: McpConnectorRouteContext,
  input: McpConnectorRouteRequest,
): Promise<Response | null> {
  return ROWS(ctx, input);
}

const ROWS = rowHandlers('mcp-connector.ts', {
  [MCP_CONNECTOR_PATH]: answerConnector,
  '/workspaces/:ws/mcp': answerBoardAddress,
});

/**
 * `/workspaces/<id>/mcp`: the same connector under a board's own address, so
 * the board router sends it to the machine that holds the board. A board
 * agent token reaches it only for its own board (the door's scope check);
 * any other caller is answered exactly as `/mcp` answers it.
 */
async function answerBoardAddress(
  ctx: McpConnectorRouteContext,
  input: McpConnectorRouteRequest,
): Promise<Response> {
  const grant = input.boardAgent;
  if (grant && grant.boardId !== input.row.params.ws) {
    return ctx.j(403, {
      error: 'out_of_board_token_scope',
      message: DOOR_NEXT_STEP.out_of_board_token_scope,
    });
  }
  return answerConnector(ctx, input);
}

async function answerConnector(
  ctx: McpConnectorRouteContext,
  input: McpConnectorRouteRequest,
): Promise<Response> {
  const socketBoard = ctx.boardOfSocket(input.req);
  if (socketBoard !== null) return ctx.host.handle(input.req, { boardId: socketBoard });
  if (input.boardAgent) return answerBoardAgent(ctx, input.req, input.boardAgent);
  if (input.visitor) return ctx.j(403, { error: 'not available to share visitors' });
  const address = ctx.requestAddress(input.req);
  const refused = refuseNonLocalAgentCaller(input.req, address);
  if (refused) return ctx.j(refused.status, refused.body);
  for (const agentId of agentsNamedBy(ctx.host, input.req)) {
    const allowed = authorizeAgentCaller({
      agentId,
      req: input.req,
      address,
      key: ctx.agentTokenKey(),
      requireToken: true,
    });
    if (!allowed.ok) return ctx.j(allowed.status, allowed.body);
  }
  return ctx.host.handle(input.req);
}

/** `/mcp` for a remote agent holding a board agent token. */
async function answerBoardAgent(
  ctx: McpConnectorRouteContext,
  req: Request,
  grant: BoardAgentClaims,
): Promise<Response> {
  const bearer = boardAgentBearerOf(req.headers);
  if (bearer === null) return ctx.j(401, { error: 'board_token_invalid' });
  ctx.presentBoardToken(grant.tokenId, bearer);
  const res = await ctx.host.handle(req, {
    boardId: grant.boardId,
    token: { tokenId: grant.tokenId, agentId: grant.agentId },
  });
  if (req.method !== 'GET' || res.status !== 200 || !res.body) return res;
  const viaTunnel = req.headers.has('cf-ray');
  return whileLive(res, () => ctx.boardAgentLive(bearer, grant.boardId, viaTunnel));
}

/**
 * The stream, ended at the first frame (a push, or the 15s keepalive) after
 * `live` turns false. Nothing it was holding is written once it has.
 */
function whileLive(res: Response, live: () => boolean): Response {
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) return controller.close();
        if (!live()) {
          await reader.cancel().catch(() => {});
          return controller.close();
        }
        controller.enqueue(value);
      } catch (err) {
        controller.error(err);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  return new Response(body, { status: res.status, headers: res.headers });
}
