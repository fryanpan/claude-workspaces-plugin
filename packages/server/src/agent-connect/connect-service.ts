/**
 * Bring your own agent: a board member connects their own Claude Code agent
 * to one board by pasting one link.
 *
 * The flow, end to end:
 *
 * 1. The member, signed in on the board, presses "Connect your agent".
 *    `makeLink` mints a one-time code for that person on that board
 *    (`connect-codes.ts`) and the page shows the link.
 * 2. The member pastes the link into Claude Code. The agent fetches it and
 *    reads instructions (`connect-markdown.ts`), then posts the same link.
 *    `redeem` spends the code, makes sure the person has an agent linked to
 *    them (`ensureAgentFor`), and mints a connect grant (`at3`,
 *    `auth/agent-grant-token.ts`) for that agent on that board.
 * 3. The agent reads the board's task list with the grant. `noteRequest`
 *    sees that read and records the grant as proven; the member's banner
 *    then says "<name>'s agent connected".
 *
 * What the agent may do is decided per request, not here: the grant's
 * ceiling is any membership, and the door refuses writes below edit and the
 * asks only a person answers (`middleware/agent-grant-limits.ts`).
 *
 * Ending it: the member disconnects, or the owner revokes from the member's
 * row (`disconnect`), and the grant's open connections are hung up. A member
 * removed from the board loses it on the next request, because every verify
 * reads the person's access, and the server's minute sweep hangs up what is
 * still open (`lapsedMemberKeys`).
 */
import { createHash } from 'node:crypto';
import type { AgentConnection } from '@claude-workspaces/core/agent-connect';
import { agentIdForName } from '@claude-workspaces/core/identity';
import type { AgentGrantRecord, AgentGrantTokens } from '../auth/agent-grant-token.ts';
import type { BoardAgentClaims } from '../auth/board-agent-token.ts';
import { boardAgentMemberKey } from '../auth/board-agent-token.ts';
import type { IdentityRecord } from '../identities.ts';
import type { PersonAgentLinks } from '../person-agent-link.ts';
import type { AccessRole } from '../share/board-access.ts';
import type { ConnectCodeError, ConnectCodes } from './connect-codes.ts';

export interface ConnectServiceDeps {
  codes: ConnectCodes;
  grants: AgentGrantTokens;
  links: Pick<PersonAgentLinks, 'leadAgentOf' | 'nameLeadAgent' | 'confirmPerson'>;
  /** An identity row by id. */
  identity: (id: string) => IdentityRecord | null;
  /** The roster row for an agent, created on first sight; null when refused. */
  upsertAgent: (agentId: string, displayName: string) => IdentityRecord | null;
  /** The person's access level on the board, or null when they hold none. */
  accessOf: (boardId: string, person: IdentityRecord) => AccessRole | null;
  boardName: (boardId: string) => string | null;
  /** Whether the board admits outside visitors right now. */
  boardOpen: (boardId: string) => boolean;
  /** Hang up everything a grant opened; the count. */
  closeConnections: (memberKey: string) => number;
  /** Tell open pages a person's connection on a board changed. */
  announce: (boardId: string, personId: string) => void;
}

export type RedeemError =
  | ConnectCodeError
  | 'board_mismatch'
  | 'not_a_member'
  | 'board_closed'
  | 'agent_unavailable';

export type RedeemResult =
  | {
      ok: true;
      token: string;
      expiresAt: number;
      boardId: string;
      boardName: string;
      agentId: string;
      /** What the agent sends as `X-CW-Agent`; resolves to `agentId`. */
      agentHeader: string;
      agentName: string;
      personName: string;
    }
  | { ok: false; error: RedeemError };

/** The first word of a person's name, for "Alice's agent". */
export function firstNameOf(person: Pick<IdentityRecord, 'displayName' | 'email'>): string {
  const name = person.displayName?.trim() || person.email?.split('@')[0] || 'Your';
  return name.split(/\s+/)[0] ?? name;
}

/** The agent's display name: "Alice's agent". */
export function agentNameFor(person: Pick<IdentityRecord, 'displayName' | 'email'>): string {
  return `${firstNameOf(person)}'s agent`;
}

/**
 * The name a person's connected agent sends as `X-CW-Agent` when they have no
 * agent yet: stable for the person, so a second setup names the same agent.
 * The MCP connector turns that header into an id with `agentIdForName`, the
 * single derivation, so the grant's agent id is that function of this name.
 */
export function agentHeaderNameFor(
  person: Pick<IdentityRecord, 'id' | 'displayName' | 'email'>,
): string {
  const slug =
    firstNameOf(person)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 24) || 'member';
  const tag = createHash('sha256').update(person.id).digest('hex').slice(0, 8);
  return `${slug}-agent-${tag}`;
}

/** The id of the agent `agentHeaderNameFor` names. */
export function agentIdFor(person: Pick<IdentityRecord, 'id' | 'displayName' | 'email'>): string {
  return agentIdForName(agentHeaderNameFor(person));
}

/**
 * The `X-CW-Agent` value that resolves to an existing agent id, or null when
 * no name does (an id not made by `agentIdForName`).
 */
export function headerNameForAgentId(agentId: string): string | null {
  const m = /^(?:agent|known)-(.+)$/.exec(agentId);
  if (!m?.[1]) return null;
  return agentIdForName(m[1]) === agentId ? m[1] : null;
}

/** Whether this request is the read that proves a connection. */
export function isTaskListRead(pathname: string, method: string, boardId: string): boolean {
  if (method.toUpperCase() !== 'GET') return false;
  return pathname === `/workspaces/${boardId}/tasks`;
}

export class ConnectService {
  constructor(private readonly deps: ConnectServiceDeps) {}

  /** A link code for a person on a board, or why not. */
  makeLink(
    boardId: string,
    person: IdentityRecord,
  ): { ok: true; code: string; expiresAt: number } | { ok: false; error: 'not_a_member' } {
    if (person.kind !== 'person' || person.status !== 'active') {
      return { ok: false, error: 'not_a_member' };
    }
    if (this.deps.accessOf(boardId, person) === null) return { ok: false, error: 'not_a_member' };
    return { ok: true, ...this.deps.codes.mint(boardId, person.id) };
  }

  /**
   * Spend a code and hand its agent a grant for the code's board.
   *
   * The order is the contract, pinned by `agent-connect-codes.test.ts`:
   * a code for another board, a closed board or a person who is no longer a
   * member is refused BEFORE the code is spent, so the member can use the
   * same link once the owner fixes it. Only a failure after the spend (the
   * agent could not be set up) costs the link.
   */
  redeem(code: string, boardId: string): RedeemResult {
    const seen = this.deps.codes.peek(code);
    if (!seen.ok) return seen;
    if (seen.boardId !== boardId) return { ok: false, error: 'board_mismatch' };
    const person = this.deps.identity(seen.personId);
    if (!person || person.kind !== 'person' || person.status !== 'active') {
      return { ok: false, error: 'not_a_member' };
    }
    if (this.deps.accessOf(boardId, person) === null) return { ok: false, error: 'not_a_member' };
    if (!this.deps.boardOpen(boardId)) return { ok: false, error: 'board_closed' };
    const spent = this.deps.codes.redeem(code);
    if (!spent.ok) return spent;
    const agentId = this.ensureAgentFor(person);
    if (agentId === null) return { ok: false, error: 'agent_unavailable' };
    const minted = this.deps.grants.mintConnect(
      agentId,
      boardId,
      person.id,
      `Connected by ${person.email ?? person.displayName}`,
    );
    if (!minted.ok) {
      return {
        ok: false,
        error: minted.error === 'person_not_on_board' ? 'not_a_member' : 'agent_unavailable',
      };
    }
    this.hangUp(minted.replaced);
    this.deps.announce(boardId, person.id);
    return {
      ok: true,
      token: minted.token,
      expiresAt: minted.expiresAt,
      boardId,
      boardName: this.deps.boardName(boardId) ?? boardId,
      agentId,
      agentHeader: headerNameForAgentId(agentId) ?? agentId,
      agentName: this.deps.identity(agentId)?.displayName ?? agentNameFor(person),
      personName: firstNameOf(person),
    };
  }

  /** The person's live connection on a board, or null. */
  connectionOf(boardId: string, personId: string): AgentConnection | null {
    return this.connections(boardId).find((c) => c.personId === personId) ?? null;
  }

  /** Every live connection on a board, newest first. */
  connections(boardId: string): AgentConnection[] {
    return this.deps.grants
      .liveConnect(boardId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((r) => this.viewOf(r));
  }

  /** End a person's connection on a board. True when there was one. */
  disconnect(boardId: string, personId: string): boolean {
    const ended = this.deps.grants.revokeConnect(boardId, personId);
    this.hangUp(ended);
    if (ended.length > 0) this.deps.announce(boardId, personId);
    return ended.length > 0;
  }

  /** Called for every request a board agent grant admitted. `json` is whether
   *  it asked for data: the same address without it is the board's page. */
  noteRequest(grant: BoardAgentClaims, pathname: string, method: string, json: boolean): void {
    const g = grant as BoardAgentClaims & { source?: string; personId?: string };
    if (g.source !== 'connect' || !g.personId) return;
    if (!json || !isTaskListRead(pathname, method, grant.boardId)) return;
    if (this.deps.grants.markProven(grant.tokenId)) this.deps.announce(grant.boardId, g.personId);
  }

  /**
   * The agent linked to this person, linking a new one when they have none.
   * An agent the person already linked is reused, so a member who set up an
   * agent another way keeps it, and a second setup names the same agent.
   */
  private ensureAgentFor(person: IdentityRecord): string | null {
    const linked = this.deps.links.leadAgentOf(person.id);
    // A linked agent is reused only when a header can name it; one that no
    // name resolves to could not open an MCP session with this key.
    if (linked !== null && headerNameForAgentId(linked) !== null) return linked;
    if (linked !== null) return null;
    const agentId = agentIdFor(person);
    const row = this.deps.upsertAgent(agentId, agentNameFor(person));
    if (!row || row.kind !== 'agent') return null;
    const named = this.deps.links.nameLeadAgent(person.id, agentId);
    if (!named.ok) return null;
    const confirmed = this.deps.links.confirmPerson(agentId, person.id);
    return confirmed.ok && confirmed.state === 'linked' ? agentId : null;
  }

  private hangUp(records: AgentGrantRecord[]): void {
    for (const r of records) this.deps.closeConnections(boardAgentMemberKey(r.boardId, r.id));
  }

  private viewOf(r: AgentGrantRecord): AgentConnection {
    const person = this.deps.identity(r.personId);
    const agent = this.deps.identity(r.agentId);
    return {
      personId: r.personId,
      personName: person ? firstNameOf(person) : r.personId,
      email: person?.email ?? null,
      agentId: r.agentId,
      agentName: agent?.displayName ?? (person ? agentNameFor(person) : r.agentId),
      connectedAt: r.createdAt,
      ...(r.provenAt !== undefined ? { provenAt: r.provenAt } : {}),
      ...(r.lastUsedAt !== undefined ? { lastUsedAt: r.lastUsedAt } : {}),
    };
  }
}
