/**
 * Bring your own agent: the shapes the board page and the server share for a
 * member's connected agent (`packages/server/src/agent-connect/`).
 */

/** The board-channel event that says a person's agent connection changed.
 *  It carries only the board and the person; the page reads the rest. */
export const AGENT_CONNECT_EVENT = 'agent-connect.changed';

/** One person's connected agent on one board. */
export interface AgentConnection {
  personId: string;
  personName: string;
  email: string | null;
  agentId: string;
  agentName: string;
  /** When the link was redeemed. */
  connectedAt: number;
  /** When the agent first read the board's task list; absent until then. */
  provenAt?: number;
  lastUsedAt?: number;
}

/** What `GET /workspaces/<id>/me/agent-connect` answers. */
export interface MyAgentConnection {
  /** False for a caller who cannot connect an agent here: nobody signed in,
   *  an owner, or somebody not on the board. The banner shows only when true. */
  available: boolean;
  /** The first word of the caller's name, for "Alice's agent". */
  name: string | null;
  connection: AgentConnection | null;
}

/** What `POST /workspaces/<id>/me/agent-connect` answers: the link to copy. */
export interface AgentConnectLink {
  url: string;
  expiresAt: number;
  madeFor: string;
}

/** What the member copies: the link with the request in front of it. Claude
 *  Code given a bare link asks what to do with it instead of opening it. */
export function connectAsk(url: string): string {
  return `Connect to my board as my agent. Open this link and follow the steps on it: ${url}`;
}
