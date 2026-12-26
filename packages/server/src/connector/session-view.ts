/**
 * What a hosted connector session's event stream carries.
 *
 * A session on this machine, or on a board's own socket, reads every frame
 * whole. A session opened with a board agent token reads a doc and a board
 * event as that token reads them over REST, plus what its own agent needs to
 * work the board (`agentSessionFrame`), unless its agent holds the board's
 * lead seat. The seat is asked per frame, because it can move while a stream
 * is open. A member's connected agent never counts as the lead, as at the
 * door (`middleware/board-agent-door.ts`): when the agent it names holds the
 * seat, a `voice.*` event naming that agent is for the lead, and not for it.
 */
import { agentSessionFrame } from '../share/redact-board-events.ts';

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
  const view = agentSessionFrame(boardId, agentId);
  const mayLead = !deps.isConnectGrant(tokenId);
  return (payload) => {
    if (deps.leadOf(boardId) !== agentId) return view(payload);
    if (mayLead) return payload;
    return payload.event.startsWith('voice.') ? undefined : view(payload);
  };
}
