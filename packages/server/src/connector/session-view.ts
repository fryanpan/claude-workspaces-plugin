/**
 * What a hosted connector session's event stream carries about a doc.
 *
 * A session on this machine, or on a board's own socket, reads every frame
 * whole. A session opened with a board agent token reads a doc as that token
 * reads it over REST (`visitorDocFrame`), unless its agent holds the board's
 * lead seat. The seat is asked per frame, because it can move while a stream
 * is open. A member's connected agent never counts as the lead, as at the
 * door (`middleware/board-agent-door.ts`).
 *
 * Only the doc half is applied. A frame's `actor` stays, because the session
 * drops its own agent's events by that id.
 */
import { visitorDocFrame } from '../share/redact-board-events.ts';

type Frame = { event: string } & Record<string, unknown>;

export interface SessionViewDeps {
  /** Whether a board agent token is a member's connected agent's grant. */
  isConnectGrant: (tokenId: string) => boolean;
  leadOf: (boardId: string) => string | undefined;
}

export function sessionEventView(
  deps: SessionViewDeps,
  session: { agentId: string; boardId: string | undefined; tokenId: string | undefined },
): ((payload: Frame) => Frame | undefined) | undefined {
  const { agentId, boardId, tokenId } = session;
  if (boardId === undefined || tokenId === undefined) return undefined;
  const view = visitorDocFrame(boardId);
  const mayLead = !deps.isConnectGrant(tokenId);
  return (payload) => (mayLead && deps.leadOf(boardId) === agentId ? payload : view(payload));
}
