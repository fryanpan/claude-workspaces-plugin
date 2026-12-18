/**
 * The door a confined agent's requests pass, ahead of every route.
 *
 * The inbox reader reads mail from outside people, so a message can try to
 * make it act. Its own Claude Code settings are not the limit: they once let
 * an unlisted tool through. So the server holds it, here, and by default
 * refuses: a confined agent reaches the four tools and the few addresses
 * written in this file, and a tool or route added later is refused until
 * someone adds it here. The inbox config says WHO is confined
 * (`inbox/config.ts`); no file says WHAT a confined agent may do.
 *
 * WHICH REQUESTS ARE ITS. A request is a confined agent's when any of these
 * names it:
 *
 *  - an `at1` agent token that verifies, or a board agent token (`at2`,
 *    `at3`) that does;
 *  - the `/mcp` identity headers (`x-cw-agent`), which are only a claim, but
 *    a claim that can only narrow what the caller gets;
 *  - the `/mcp` session its `Mcp-Session-Id` was opened as.
 *
 * The hosted connector puts the agent's token on EVERY REST call it makes
 * for a confined agent (`connector/session-factory.ts`), so an allowed tool
 * cannot reach an address that is not listed either.
 *
 * WHAT THIS DOES NOT STOP. A request that does not name the agent. Loopback
 * with no token is trusted on this server, and so is a board's socket, so a
 * program the agent could start itself (a shell running `curl`) is not
 * confined by this, whether it names nobody or somebody else. The plugin's
 * hooks name nobody either, so they go on working. The limit covers what the
 * session can do through its plugin's tools; a reader must have no shell and
 * no other way to send a request. `docs/architecture/security.md` says the
 * same.
 */
import { agentBearerOf } from '../auth/agent-token.ts';
import { boardAgentBearerOf } from '../auth/board-agent-token.ts';
import { readIdentityHeaders, resolveIdentity } from '../connector/identity.ts';
import { RPC, isRecord, rpcError, rpcIdOf, rpcResult } from '../connector/protocol.ts';

export const CONFINED_ERROR = 'agent-confined';

/** The connector's own limit (`BODY_MAX_BYTES`, connector/host.ts), held
 *  here too because this reads the body first. */
const BODY_MAX_BYTES = 16 * 1024 * 1024;

/**
 * The tools a confined agent may call, and the arguments of each. An
 * argument that is not listed is refused too: `docId` on any tool call makes
 * the connector subscribe the session to that doc.
 */
const CONFINED_TOOLS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['post_inbox_rows', new Set(['pass', 'rows', 'run', 'dismiss', 'order'])],
  ['read_inbox_rows', new Set(['offset'])],
  [
    'attach_agent',
    new Set([
      'workspaceId',
      'agentId',
      'runtime',
      'capabilities',
      'subscribe',
      'claimSeat',
      'backlog',
    ]),
  ],
  ['heartbeat', new Set(['workspaceId', 'agentId', 'toolCallAt'])],
]);

/** The MCP messages a confined session may send. `tools/call` is then held
 *  to the list above. */
const CONFINED_RPC = new Set(['initialize', 'ping', 'tools/list', 'tools/call']);

type Json = Record<string, unknown>;
/** What is wrong with a body, or null. */
type BodyCheck = (body: Json, agentId: string) => string | null;

interface AllowedRoute {
  method: string;
  /** Segments; `:self` must be the confined agent's own id. */
  path: readonly string[];
  body?: BodyCheck;
}

const route = (method: string, path: string, body?: BodyCheck): AllowedRoute => ({
  method,
  path: path.split('/').slice(1),
  ...(body ? { body } : {}),
});

/** An attach speaks for this agent, as the local session it is. It may not
 *  ask for the lead seat; one that does not say is attached without claiming
 *  (`routes/workspace-attachments.ts`), and keeps a seat it already holds. */
const attachesItself: BodyCheck = (b, agentId) => {
  if (b.agentId !== undefined && b.agentId !== agentId) return 'it may attach only itself';
  if (b.runtime !== undefined && b.runtime !== 'claude-code-local')
    return 'it may attach only as claude-code-local';
  if (b.claimSeat === true) return 'it may not claim a lead seat';
  return b.endpoint === undefined ? null : 'it may not register an endpoint';
};

/** It may watch boards, never a doc or a task by its own key. */
const watchesBoards: BodyCheck = (b) => {
  const add = b.add ?? [];
  const boards = Array.isArray(add) && add.every((k) => typeof k === 'string' && /^ws:/.test(k));
  return boards ? null : 'it may watch only boards';
};

/**
 * Every address a confined agent reaches, and what needs it. The first group
 * is the four tools; the second is what the plugin sends by itself.
 */
const CONFINED_ROUTES: readonly AllowedRoute[] = [
  // post_inbox_rows (a scheduled run is closed by its `run`) and read_inbox_rows.
  route('POST', '/inbox/rows'),
  route('GET', '/inbox/rows'),
  // attach_agent, and the re-attach when a session's watches are restored.
  route('POST', '/workspaces/:ws/agents', attachesItself),
  // heartbeat, and the keepalive that rides other tool calls.
  route('POST', '/workspaces/:ws/agents/:self/heartbeat'),

  // The session's own token: the relay asks for it before it connects.
  route('GET', '/api/agent-token'),
  route('GET', '/api/agents/:self/token'),
  // The connector itself, under both of its addresses: POST is a message, GET
  // the stream a scheduled run's wake arrives on, DELETE the goodbye.
  route('POST', '/mcp'),
  route('GET', '/mcp'),
  route('DELETE', '/mcp'),
  route('POST', '/workspaces/:ws/mcp'),
  route('GET', '/workspaces/:ws/mcp'),
  route('DELETE', '/workspaces/:ws/mcp'),
  // The boards it watches: read back after a restart, written by an attach.
  route('GET', '/api/agents/:self/watches'),
  route('POST', '/api/agents/:self/watches', watchesBoards),
  // Its event stream, for a connector that dials it over a socket.
  route('GET', '/events/agent/:self'),
  // Receipts. Without one the server sends the same message again for ever.
  route('POST', '/workspaces/:ws/comment-queue/:id/ack'),
  route('POST', '/workspaces/:ws/voice-queue/:id/ack'),
];

export interface ConfinedAgentDoorDeps {
  /** Whether the config confines this agent. Read per request. */
  isConfined: (agentId: string) => boolean;
  /** The agent an `at1` verifies as, or null. */
  agentOfToken: (bearer: string) => string | null;
  /** The agent an `at2` or `at3` verifies as, or null. */
  agentOfBoardToken: (bearer: string, viaEdge: boolean) => string | null;
  /** The agent a live `/mcp` session was opened as. */
  agentOfSession: (sessionId: string) => string | undefined;
  log: (line: string) => void;
}

/** The refusal's body. `refused` is the tool or the method and path. */
export interface ConfinedRefusal {
  error: typeof CONFINED_ERROR;
  tool?: string;
  route?: string;
  message: string;
}

const clip = (s: string) => (s.length > 200 ? `${s.slice(0, 200)}…` : s);

function toolRefusal(name: string, why?: string): ConfinedRefusal {
  const tool = clip(name);
  return {
    error: CONFINED_ERROR,
    tool,
    message: why
      ? `This agent is confined: ${tool} was refused, because ${why}.`
      : `This agent is confined: ${tool} was refused. It may call only ${[...CONFINED_TOOLS.keys()].join(', ')}.`,
  };
}

function routeRefusal(req: Request, pathname: string, why?: string): ConfinedRefusal {
  const at = clip(`${req.method} ${pathname}`);
  return {
    error: CONFINED_ERROR,
    route: at,
    message: `This agent is confined: ${at} was refused${why ? `, because ${why}` : ''}.`,
  };
}

/** Why a confined agent may not make this tool call, or null. */
export function refuseConfinedTool(params: unknown, agentId: string): ConfinedRefusal | null {
  const name = isRecord(params) && typeof params.name === 'string' ? params.name : '(no name)';
  const known = CONFINED_TOOLS.get(name);
  if (!known || !isRecord(params)) return toolRefusal(name);
  const args = params.arguments ?? {};
  if (!isRecord(args)) return toolRefusal(name, 'its arguments are not an object');
  const extra = Object.keys(args).find((k) => !known.has(k));
  if (extra !== undefined) return toolRefusal(name, `it may not pass ${clip(extra)}`);
  if (args.agentId !== undefined && args.agentId !== agentId)
    return toolRefusal(name, 'it may speak only for itself');
  const why = name === 'attach_agent' ? attachesItself(args, agentId) : null;
  return why ? toolRefusal(name, why) : null;
}

const decoded = (segment: string): string | null => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
};

function allowedRoute(method: string, pathname: string, agentId: string): AllowedRoute | null {
  const got = pathname.split('/').slice(1);
  const matches = (r: AllowedRoute) =>
    r.method === method &&
    r.path.length === got.length &&
    r.path.every((want, i) => {
      const segment = got[i] ?? '';
      if (want === ':self') return decoded(segment) === agentId;
      return want.startsWith(':') ? segment !== '' : segment === want;
    });
  return CONFINED_ROUTES.find(matches) ?? null;
}

const isConnector = (pathname: string) => /^(\/workspaces\/[^/]+)?\/mcp$/.test(pathname);

/** The answer to a connector POST holding a refused message, or null. One
 *  refused message refuses the whole batch, so none of it runs. */
function refuseMessages(parsed: unknown, agentId: string): [ConfinedRefusal, Response] | null {
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  let refusal: ConfinedRefusal | null = null;
  let isTool = false;
  for (const m of messages) {
    // A notification or a response is answered by nothing and runs nothing;
    // a message that is not one is the connector's to refuse.
    if (!isRecord(m) || typeof m.method !== 'string') continue;
    isTool = m.method === 'tools/call';
    if (isTool) refusal = refuseConfinedTool(m.params, agentId);
    else if (!CONFINED_RPC.has(m.method) && !m.method.startsWith('notifications/'))
      refusal = toolRefusal(m.method);
    if (refusal) break;
  }
  if (!refusal) return null;
  const said = refusal;
  const answers = messages.flatMap((m) => {
    const id = rpcIdOf(m);
    if (id === undefined) return [];
    return isTool
      ? [rpcResult(id, { isError: true, content: [{ type: 'text', text: JSON.stringify(said) }] })]
      : [rpcError(id, RPC.invalidRequest, `${CONFINED_ERROR}: ${said.message}`)];
  });
  if (answers.length === 0) return [said, new Response(null, { status: 202 })];
  return [said, Response.json(Array.isArray(parsed) ? answers : answers[0])];
}

/**
 * The door: null when the request is no confined agent's (decided without
 * reading its body), otherwise a promise of the refusal, or of null when the
 * request may go on.
 */
export function confinedAgentDoor(
  deps: ConfinedAgentDoorDeps,
): (req: Request) => Promise<Response | null> | null {
  return (req) => {
    const agentId = agentsNamedBy(deps, req).find((id) => deps.isConfined(id));
    return agentId === undefined ? null : judge(deps, req, agentId);
  };
}

function agentsNamedBy(deps: ConfinedAgentDoorDeps, req: Request): string[] {
  const ids: (string | null | undefined)[] = [];
  const bearer = agentBearerOf(req.headers);
  if (bearer !== undefined) ids.push(deps.agentOfToken(bearer));
  const board = boardAgentBearerOf(req.headers);
  if (board !== null) ids.push(deps.agentOfBoardToken(board, req.headers.has('cf-ray')));
  const sid = req.headers.get('mcp-session-id');
  if (sid) ids.push(deps.agentOfSession(sid));
  if (req.headers.has('x-cw-agent') || req.headers.has('x-cw-agent-legacy')) {
    const read = readIdentityHeaders(req.headers);
    const resolved = read.ok ? resolveIdentity(read.headers, sid ?? '') : null;
    if (resolved?.ok) ids.push(resolved.identity.author.id);
  }
  return ids.filter((id): id is string => typeof id === 'string');
}

async function judge(
  deps: ConfinedAgentDoorDeps,
  req: Request,
  agentId: string,
): Promise<Response | null> {
  const { pathname } = new URL(req.url);
  const refuse = (said: ConfinedRefusal, res: Response) => {
    // Quoted, because a tool name or a path is the caller's own text.
    deps.log(`[confined] ${agentId} refused ${JSON.stringify(said.tool ?? said.route)}`);
    return res;
  };
  const refuseRoute = (why?: string) => {
    const said = routeRefusal(req, pathname, why);
    return refuse(said, Response.json(said, { status: 403 }));
  };
  const allowed = allowedRoute(req.method, pathname, agentId);
  if (!allowed) return refuseRoute();
  const connector = req.method === 'POST' && isConnector(pathname);
  if (!connector && !allowed.body) return null;
  if (Number(req.headers.get('content-length') ?? '0') > BODY_MAX_BYTES)
    return refuseRoute('its body is too large');
  let body: unknown;
  try {
    body = JSON.parse(await req.clone().text());
  } catch {
    return refuseRoute('its body is not JSON');
  }
  if (connector) {
    const refused = refuseMessages(body, agentId);
    return refused ? refuse(...refused) : null;
  }
  const why = isRecord(body)
    ? (allowed.body?.(body, agentId) ?? null)
    : 'its body is not an object';
  return why ? refuseRoute(why) : null;
}
