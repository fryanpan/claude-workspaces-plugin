/**
 * A member's own agent on a board: the banner's link, the member's
 * disconnect, and the owner's revoke (`agent-connect/connect-service.ts`).
 *
 *   GET    /workspaces/<id>/me/agent-connect          my connection here, or none
 *   POST   /workspaces/<id>/me/agent-connect          a link for my agent (once, 15 min)
 *   DELETE /workspaces/<id>/me/agent-connect          disconnect my agent
 *   GET    /workspaces/<id>/agent-connections         every member's connected agent
 *   DELETE /workspaces/<id>/agent-connections/<pid>   the owner revokes one (owner)
 *
 * Whose connection is decided by the proof alone: a person's session cookie
 * or Access assertion (`provenIdentityFor`). A request carrying any
 * `Authorization` header, or one a board agent's token admitted, is refused,
 * so an agent can neither make a link for itself nor end anybody's. The
 * global write gate has already refused a cross-origin credentialed write.
 *
 * The board's owners are not offered a link: an agent grant never holds the
 * owner role, and the owner's agents connect on the owner's own machine.
 *
 * The list is every member's to read, as the member list is: a member who
 * cannot see which agents work the board cannot know who reads what they
 * write. It carries no token, code or grant id.
 *
 * The owner's revoke is refused to every share visitor, an invited Owner
 * included, as the member writes beside it are (`workspace-members.ts`).
 * Revoking only narrows access, so it needs no owner proof beyond that.
 */
import type { MyAgentConnection } from '@claude-workspaces/core/agent-connect';
import { type ConnectService, firstNameOf } from '../agent-connect/connect-service.ts';
import type { IdentityRecord } from '../identities.ts';
import type { AccessRole } from '../share/board-access.ts';
import { safeDecodeSegment } from '../workspace-path.ts';
import type { WorkspaceRouteRequest } from './workspace-routes-context.ts';

export interface AgentConnectRoutesContext {
  service: ConnectService;
  /** The person's access level on a board, or null when they hold none. */
  accessOf: (boardId: string, person: IdentityRecord) => AccessRole | null;
  j: (status: number, body: unknown) => Response;
}

export async function handleAgentConnectRoutes(
  ctx: AgentConnectRoutesContext,
  rq: WorkspaceRouteRequest,
): Promise<Response | undefined> {
  const { scope } = rq;
  if (!scope) return undefined;
  const rest = scope.rest;
  if (rest === 'me/agent-connect') return mine(ctx, rq, scope.workspaceId);
  if (rest === 'agent-connections') {
    if (rq.req.method !== 'GET') return ctx.j(405, { error: 'method not allowed' });
    return ctx.j(200, { connections: ctx.service.connections(scope.workspaceId) });
  }
  const m = rest.match(/^agent-connections\/([^/]+)$/);
  if (m) return ownerRevoke(ctx, rq, scope.workspaceId, safeDecodeSegment(m[1] ?? ''));
  return undefined;
}

function refuseAgent(ctx: AgentConnectRoutesContext, rq: WorkspaceRouteRequest): Response | null {
  if (rq.boardAgent || rq.req.headers.has('authorization')) {
    return ctx.j(403, {
      error: 'person_proof_required',
      message: 'Only a person signed in on the board can do this, from the board’s own page.',
    });
  }
  return null;
}

async function mine(
  ctx: AgentConnectRoutesContext,
  rq: WorkspaceRouteRequest,
  boardId: string,
): Promise<Response> {
  const { j } = ctx;
  const method = rq.req.method;
  if (method !== 'GET' && method !== 'POST' && method !== 'DELETE') {
    return j(405, { error: 'method not allowed' });
  }
  const refused = refuseAgent(ctx, rq);
  if (refused) return refused;
  const me = rq.provenIdentityFor?.() ?? null;
  const person = me && me.kind === 'person' ? me : null;
  const access = person ? ctx.accessOf(boardId, person) : null;
  if (method === 'GET') {
    const answer: MyAgentConnection = {
      available: person !== null && access !== null && access !== 'owner',
      name: person ? firstNameOf(person) : null,
      connection: person ? ctx.service.connectionOf(boardId, person.id) : null,
    };
    return j(200, answer);
  }
  if (!person) {
    return j(401, { error: 'not_signed_in', message: 'Sign in to the board, then try again.' });
  }
  if (method === 'DELETE') {
    const ended = ctx.service.disconnect(boardId, person.id);
    return j(200, { ok: true, disconnected: ended });
  }
  if (access === 'owner') {
    return j(403, {
      error: 'owner_agents_local',
      message: 'The board’s owners connect their agents on their own machine; no link is needed.',
    });
  }
  const link = ctx.service.makeLink(boardId, person);
  if (!link.ok) {
    return j(403, {
      error: 'not_a_member',
      message: 'You are not a member of this board. Ask its owner to add you.',
    });
  }
  const origin = rq.requestOriginFor?.() ?? new URL(rq.req.url).origin;
  return j(201, {
    url: `${origin}/workspaces/${encodeURIComponent(boardId)}/connect/${link.code}`,
    expiresAt: link.expiresAt,
    madeFor: firstNameOf(person),
  });
}

async function ownerRevoke(
  ctx: AgentConnectRoutesContext,
  rq: WorkspaceRouteRequest,
  boardId: string,
  personId: string,
): Promise<Response> {
  const { j } = ctx;
  if (rq.req.method !== 'DELETE') return j(405, { error: 'method not allowed' });
  const refused = refuseAgent(ctx, rq);
  if (refused) return refused;
  if (rq.visitor) {
    return j(403, {
      error: 'owner_only',
      message: 'Only the person whose machine this board is on can revoke another member’s agent.',
    });
  }
  const notOwner = rq.requireOwner(boardId);
  if (notOwner) return notOwner;
  if (!/^[A-Za-z0-9_.:@+-]{1,200}$/.test(personId)) return j(400, { error: 'bad person id' });
  const ended = ctx.service.disconnect(boardId, personId);
  return ended ? j(200, { ok: true }) : j(404, { error: 'not_connected' });
}
