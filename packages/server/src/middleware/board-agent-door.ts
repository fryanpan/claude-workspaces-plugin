/**
 * The door a board-scoped agent token (`at2`, `auth/board-agent-token.ts`)
 * comes in through, and what it may reach once in.
 *
 * Run by `request-admission.ts` for any request carrying an `at2` bearer,
 * after the host is classified and the master switch has answered, and
 * instead of every other branch: a request that presents this token is
 * judged by it and nothing else, so it can never fall back onto the wider
 * grant its host would otherwise give.
 *
 * Two hosts honour it:
 *
 * - **The operator's proxied hostname** (`proxied-local`), through the
 *   tunnel. The Access application in front of it must have admitted the
 *   request — a service token, which names no email, is exactly what is
 *   expected — and then the token, not the email allowlist, says who. Under
 *   `CW_SIGNIN=better-auth` no Access application is in front, and the
 *   token is the whole proof (`accessInFront: false`).
 * - **A local hostname from a loopback peer**, off the tunnel. A caller on
 *   this machine could omit the token and be trusted-local; presenting one
 *   only narrows it, which is what a test or a co-located relay wants.
 *
 * Every other host refuses it, and so does a browser: the holder is a
 * process, and a page carrying one is a token lifted from somewhere.
 *
 * What it reaches is `collabScope` with its own board as the only board it
 * is a member of — the allowlist a board member is judged by, so the operator
 * verbs a member is refused (Mac paths, mounts, deploy, share administration,
 * the doc list, every other board) are refused here by the same lines, and a
 * route added to one is added to both — plus its own watch set, which the
 * route then filters to that board, plus the hosted MCP connector at `/mcp`,
 * which `routes/mcp-connector.ts` then holds to this token's agent and board,
 * plus the doc reads and edits
 * `middleware/board-doc-edit-scope.ts` names on its board's docs and the
 * task writes `middleware/board-task-scope.ts` names on its board's tasks.
 *
 * A token the server holds for a session opened on a board's own socket
 * (`held`, `connector/board-token-lease.ts`) is that board's lead, and also
 * reaches what `middleware/lead-scope.ts` names on its board. Its value
 * never leaves the server's process, so only the server's own hosted
 * connector presents one.
 *
 * A token whose agent holds its board's lead seat (`leadOf`, the seat
 * `set_workspace_lead` writes) is that board's lead too, so a lead session
 * off this machine can post status, attach, ack its queue and bind its docs.
 * It counts on either host: through the edge for a relay's direct REST, and
 * on loopback because the hosted connector's REST calls for an edge `/mcp`
 * session arrive there carrying the token the session presented. Either way
 * it reaches `lead-scope.ts` without the folder bind and the push
 * (`machineVerbs: false`), and is refused on a board closed to outside
 * visitors (`request-admission.ts`), as a member's token is. No board token
 * can move the seat: `PUT …/lead` is in neither scope.
 */
import type { BoardAgentClaims } from '../auth/board-agent-token.ts';
import { boardAgentMemberKey } from '../auth/board-agent-token.ts';
import { type GrantLimitClaims, grantLimitRefusal } from './agent-grant-limits.ts';
import { boardDocEditAllows } from './board-doc-edit-scope.ts';
import { boardTaskWriteAllows } from './board-task-scope.ts';
import type { CfAccessResult } from './cf-access.ts';
import { type ShareTarget, collabScope, isLoopbackAddress } from './host-guard.ts';
import { leadScopeAllows } from './lead-scope.ts';
import { isBrowserRequest } from './write-gate.ts';

export interface BoardAgentDoorInput {
  req: Request;
  pathname: string;
  /** What `classifyHost` decided for this request. */
  hostKind: string;
  /** The `at2` value presented. */
  bearer: string;
  /** The request's socket peer address. */
  address: string | undefined;
  /** The Access verifier for the operator's proxied hostname, or null. */
  proxiedVerifier: ((req: Request) => Promise<CfAccessResult>) | null;
  /**
   * Whether an Access application fronts the proxied hostname. False once
   * `CW_SIGNIN=better-auth` is in force (`middleware/signin-door.ts`): no
   * stamp can arrive, so the token alone says who. Absent means true.
   */
  accessInFront?: boolean;
  /** The claims a bearer still attests to (MAC, record, not revoked), or null. */
  /** `via` is where the request came from, which an `at3` records as its
   *  last use (`auth/agent-grant-token.ts`). */
  grantFor: (bearer: string, via?: 'loopback' | 'edge') => BoardAgentClaims | null;
  /** Every workspace an id belongs to, as `collabScope` asks it. */
  workspacesOf: (id: string) => string[];
  /** Whether a token id is one the server holds for a board socket session. */
  held: (tokenId: string) => boolean;
  /** The agent holding a board's lead seat, or undefined for an empty seat
   *  or an unknown board. */
  leadOf: (boardId: string) => string | undefined;
  j: (status: number, body: unknown) => Response;
}

export type BoardAgentDoorVerdict =
  | { ok: false; response: Response }
  | {
      ok: true;
      grant: BoardAgentClaims;
      target: ShareTarget;
      memberKey: string;
      /** True for a token the server holds for its board's lead, or one
       *  whose agent holds the board's lead seat. */
      lead: boolean;
      /** True when the lead is the seat's, not a token the server holds: a
       *  holder that may be off this machine, so it is treated as outside. */
      seatLead: boolean;
    };

const MCP_METHODS = new Set(['GET', 'POST', 'DELETE']);
const BROKER_CALL_PATH = '/broker/call';
const WATCHES_PATH = /^\/api\/agents\/([^/]+)\/watches$/;
/** The agent's own side of its person link, and its private replies to that
 *  person. The routes check the link itself (`routes/agent-identity.ts`,
 *  `routes/private-messages.ts`). */
const OWN_PERSON_PATH = /^\/api\/agents\/([^/]+)\/(?:person|messages\/[^/]+)$/;

/**
 * May this token reach this path? Its own watch set, its own renewal, or what
 * a member of its one board may reach on that board. A path naming no board — the app shell,
 * the session probe — is refused: a process has no page to render.
 */
export function boardAgentScopeAllows(
  pathname: string,
  method: string,
  grant: BoardAgentClaims,
  workspacesOf: (id: string) => string[],
  lead = false,
  /** A lead from this machine; false for one admitted through the edge. */
  onMachine = true,
): boolean {
  // Renewing itself: the route answers a fresh value for this token's own
  // record and nothing else (`routes/board-tokens.ts`).
  if (pathname === '/api/board-tokens/refresh') return method.toUpperCase() === 'POST';
  // The hosted connector: a remote agent's session, which the route opens as
  // this token's agent, held to this token's board (`routes/mcp-connector.ts`).
  if (pathname === '/mcp' || pathname === `/workspaces/${grant.boardId}/mcp`) {
    return MCP_METHODS.has(method.toUpperCase());
  }
  const watches = pathname.match(WATCHES_PATH);
  if (watches) {
    const m = method.toUpperCase();
    return decoded(watches[1] ?? '') === grant.agentId && (m === 'GET' || m === 'POST');
  }
  const own = pathname.match(OWN_PERSON_PATH);
  if (own) return decoded(own[1] ?? '') === grant.agentId && method.toUpperCase() === 'POST';
  if (lead && leadScopeAllows(pathname, method, grant.boardId, workspacesOf, onMachine))
    return true;
  // The broker, for a walled lead's own socket session only: the token the
  // server holds for it, presented on loopback by the server's own connector.
  // `routes/broker.ts` checks the hold again and holds the call to this
  // token's board's policy.
  if (lead && onMachine && pathname === BROKER_CALL_PATH) return method.toUpperCase() === 'POST';
  if (boardDocEditAllows(pathname, method, grant.boardId, workspacesOf)) return true;
  if (boardTaskWriteAllows(pathname, method, grant.boardId, workspacesOf)) return true;
  const scope = collabScope(pathname, method, {
    workspacesOf,
    isMember: (workspaceId) => workspaceId === grant.boardId,
  });
  return scope.allowed && scope.target.workspaceId === grant.boardId;
}

/**
 * The next step for each refusal this door gives, in words an agent can pass
 * to its person. A connected agent is told every refusal's next step
 * (`docs/architecture/agent-connect.md`), so none answers a bare code.
 */
export const DOOR_NEXT_STEP: Readonly<Record<string, string>> = {
  access_not_configured:
    'This board’s server cannot check agent keys at this address yet. Tell the board’s owner.',
  board_token_remote:
    'This key works only at the board’s public address. Use the addresses your connect link gave you.',
  board_token_host:
    'This key does not work at this address. Use the addresses your connect link gave you.',
  board_token_browser:
    'A board key works only from an agent, not from a browser. Paste the connect link into Claude Code instead.',
  out_of_board_token_scope:
    'Your key reaches only its own board, and not this address on it. Use the addresses your connect link gave you, or ask your person to do this on the board.',
  edge_refused:
    'The sign-in in front of this board refused the request. Ask your person to press Connect your agent on the board again, then paste the new link here.',
};

export async function admitBoardAgent(input: BoardAgentDoorInput): Promise<BoardAgentDoorVerdict> {
  const { req, pathname, hostKind, j } = input;
  const refuse = (status: number, error: string): BoardAgentDoorVerdict => ({
    ok: false,
    response: j(status, { error, message: DOOR_NEXT_STEP[error] }),
  });
  if (hostKind === 'proxied-local') {
    if (input.accessInFront !== false) {
      if (!input.proxiedVerifier) return refuse(503, 'access_not_configured');
      const result = await input.proxiedVerifier(req);
      if (!result.ok) {
        return {
          ok: false,
          response: j(result.status, { error: result.error, message: DOOR_NEXT_STEP.edge_refused }),
        };
      }
    }
  } else if (hostKind === 'local') {
    if (req.headers.has('cf-ray') || !isLoopbackAddress(input.address)) {
      return refuse(403, 'board_token_remote');
    }
  } else {
    return refuse(403, 'board_token_host');
  }
  if (isBrowserRequest(req.headers)) return refuse(403, 'board_token_browser');
  // Forged, tampered, never issued, revoked, or disagreeing with its record:
  // one answer, so a caller learns nothing about which check refused.
  const grant = input.grantFor(input.bearer, hostKind === 'proxied-local' ? 'edge' : 'loopback');
  if (!grant) {
    return {
      ok: false,
      response: j(401, {
        error: 'board_token_invalid',
        message:
          'This board connection no longer works. Ask your person to press Connect your agent on the board again, then paste the new link here.',
      }),
    };
  }
  // A member's connected agent: never more than its member, never what only
  // a person does (`agent-grant-limits.ts`). Before the scope check, so it
  // only ever narrows.
  const limited = grantLimitRefusal(pathname, req.method, req.headers, grant as GrantLimitClaims);
  if (limited) {
    return {
      ok: false,
      response: j(limited.status, { error: limited.error, message: limited.message }),
    };
  }
  // Off the tunnel, from loopback, a token the server holds: where the
  // server's own connector is. Otherwise, a token whose agent the board's
  // lead seat names — through the edge, or on loopback, which is where the
  // hosted connector's REST calls for an edge session arrive carrying the
  // token that session presented (`connector/session-factory.ts`).
  // A member's connected agent is never a lead, even when the agent it names
  // holds the seat: its ceiling is its member's access (`agent-grant-limits.ts`).
  const connected = (grant as GrantLimitClaims).source === 'connect';
  const heldLead = !connected && hostKind === 'local' && input.held(grant.tokenId);
  const seatLead = !connected && !heldLead && input.leadOf(grant.boardId) === grant.agentId;
  const lead = heldLead || seatLead;
  if (!boardAgentScopeAllows(pathname, req.method, grant, input.workspacesOf, lead, heldLead)) {
    return refuse(403, 'out_of_board_token_scope');
  }
  return {
    ok: true,
    grant,
    target: { workspaceId: grant.boardId },
    memberKey: boardAgentMemberKey(grant.boardId, grant.tokenId),
    lead,
    seatLead,
  };
}

function decoded(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}
