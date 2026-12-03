/**
 * What a member's connected agent may not do, judged on every request its
 * connect grant makes (`auth/agent-grant-token.ts`, `source: 'connect'`).
 *
 * Run by the board-agent door after the grant verifies and before the scope
 * check (`middleware/board-agent-door.ts`), so it narrows what the token
 * scope would allow and never widens it. Two rules:
 *
 * - **Never more than its member.** The grant's claims carry the person's
 *   access level, read on this request's verify. Below edit (comment or
 *   view), every write is refused: any method other than GET or HEAD, and any
 *   websocket upgrade, whose frames are writes this door never sees. The
 *   board's roles mode does not soften it: a report-only board still refuses
 *   a reader's agent, because Bryan's rule for it is "no holes" (3 Dec).
 *   A comment member's agent may make the writes the route role rules
 *   (`route-role-rules.ts`) allow a commenter, read off the same table the
 *   member's own requests are judged by: a new comment or reply, an edit of
 *   its own comment, and moving a comment's anchor. Resolving a thread is an
 *   edit-level write, so a comment member's agent cannot. A view member's
 *   agent makes no write at all, its own bookkeeping included.
 * - **Never what only people do.** Answering a review item, a task's
 *   decision or a thread's ask, and asking for more before answering, are a
 *   person's acts whatever their level (`PERSON_ONLY_ROUTES` in
 *   `route-role-rules.ts`), so those writes are refused to every connect
 *   grant.
 *
 * A few writes are the agent's own and touch no board content, so they pass
 * at every level: renewing its own token, the MCP transport itself (each
 * tool call it makes comes back through this door as its own REST request),
 * its own watch set, and its own side of its person link and private replies.
 * Each is held to the token's own agent by the door's scope check.
 */
import { isPersonOnly, roleMeets, roleNeedFor } from '../route-role-rules.ts';
import type { AccessRole } from '../share/board-access.ts';

/** The claims this module reads off a verified grant. */
export interface GrantLimitClaims {
  source?: 'connect';
  access?: AccessRole;
  boardId: string;
}

export interface GrantLimitRefusal {
  status: 403;
  error: 'view_only' | 'comment_only' | 'people_only';
  message: string;
}

/** The agent's own writes, which touch no board content. */
function isOwnWrite(pathname: string, boardId: string): boolean {
  return (
    pathname === '/api/board-tokens/refresh' ||
    pathname === '/mcp' ||
    pathname === `/workspaces/${boardId}/mcp` ||
    /^\/api\/agents\/[^/]+\/(?:watches|person|messages\/[^/]+)$/.test(pathname)
  );
}

function isRead(method: string, headers: Headers): boolean {
  const m = method.toUpperCase();
  if (m !== 'GET' && m !== 'HEAD') return false;
  return headers.get('upgrade')?.toLowerCase() !== 'websocket';
}

/** The refusal for this request, or null when the grant may make it. */
export function grantLimitRefusal(
  pathname: string,
  method: string,
  headers: Headers,
  claims: GrantLimitClaims,
): GrantLimitRefusal | null {
  if (claims.source !== 'connect') return null;
  if (isRead(method, headers)) return null;
  if (isOwnWrite(pathname, claims.boardId)) return null;
  if (isPersonOnly(pathname)) {
    return {
      status: 403,
      error: 'people_only',
      message:
        'Review items and decisions are asks for a person, so your person answers them, or asks for more, on the board. You can comment on the task instead.',
    };
  }
  const access = claims.access;
  if (access === 'edit' || access === 'owner') return null;
  const upgrade = headers.get('upgrade')?.toLowerCase() === 'websocket';
  if (access === 'comment' && !upgrade && roleMeets('comment', roleNeedFor(pathname, method))) {
    return null;
  }
  return {
    status: 403,
    error: access === 'comment' ? 'comment_only' : 'view_only',
    message:
      access === 'comment'
        ? 'Your person can comment on this board, so their agent can read, comment and reply but not change it. Ask the board’s owner for edit access.'
        : 'Your person can view this board, so their agent can only read it. Ask the board’s owner for edit access.',
  };
}
