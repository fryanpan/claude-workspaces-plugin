/**
 * Who is where in the workspace's presence room, and where following one of
 * them leads — the pure half, read by the board, a doc page and a whiteboard.
 *
 * The rule is `@claude-workspaces/core/workspace-presence`'s: a person is ONE
 * spot (the most recently active of their tabs), an agent is the spot it
 * last pointed at. A follow goes to the newest of the person's tabs that
 * leads (`LEADS_FIELD`), so a tab they opened without bringing their
 * followers along does not take them. A chip's key names the participant — `p-<identity>` or
 * `a-<agentId>` — exactly as the board's strip always has, so a follow armed
 * on any page means the same participant on every other.
 */
import { agentIdForName } from '@claude-workspaces/core/identity';
import {
  AGENT_SPOTS_FIELD,
  type AgentSpot,
  LEADS_FIELD,
  PERSON_SPOT_FIELD,
  type PresenceSpot,
  parseAgentSpots,
  parseSpot,
} from '@claude-workspaces/core/workspace-presence';
import {
  type PresenceChip,
  type PresencePerson,
  presenceIdentity,
} from '../board/board-presence-model.ts';

/** A person's row as the room carries it, with the spot their page set. */
export interface RoomPerson extends PresencePerson {
  spot: PresenceSpot;
  /** False on a tab its person has not brought their followers to. */
  leads: boolean;
}

/** Awareness states, as `Awareness.getStates()` hands them over. */
export type RoomStates = Map<number, unknown>;

/**
 * Every person in the room, one row per TAB (the strip folds tabs itself).
 * A board tab announces only `surface: 'board'`, and a page older than the
 * spot field only `surface` + `docId`, so a missing spot is rebuilt from
 * those rather than read as nowhere.
 */
export function peopleFromStates(states: RoomStates, selfClientId: number): RoomPerson[] {
  const people: RoomPerson[] = [];
  states.forEach((raw, clientId) => {
    const s = raw as
      | {
          user?: { id?: string; name?: string };
          surface?: string;
          docId?: string;
          lastActive?: number;
          [PERSON_SPOT_FIELD]?: unknown;
          [LEADS_FIELD]?: unknown;
        }
      | undefined;
    if (!s?.user?.name) return;
    const surface = s.surface ?? 'board';
    const spot = parseSpot(s[PERSON_SPOT_FIELD]) ??
      parseSpot(surface === 'board' ? { surface } : { surface, docId: s.docId }) ?? {
        surface: 'board',
      };
    people.push({
      clientId,
      userId: s.user.id,
      name: s.user.name,
      surface,
      ...(s.docId ? { docId: s.docId } : {}),
      lastActive: s.lastActive ?? Date.now(),
      self: clientId === selfClientId,
      spot,
      leads: s[LEADS_FIELD] !== false,
    });
  });
  return people;
}

/** Every agent spot the server announced, newest point per agent. */
export function agentSpotsFromStates(states: RoomStates): Map<string, AgentSpot> {
  const out = new Map<string, AgentSpot>();
  states.forEach((raw) => {
    const s = raw as Record<string, unknown> | undefined;
    if (!s || s.user !== undefined) return;
    for (const [id, spot] of parseAgentSpots(s[AGENT_SPOTS_FIELD])) {
      const prev = out.get(id);
      if (!prev || spot.seq > prev.seq) out.set(id, spot);
    }
  });
  return out;
}

/**
 * The spot following `key` leads to, or null when they are not in the room.
 * An agent chip on the board is keyed by the roster's id, which may be the
 * agent's name rather than its author id, so both spellings are tried.
 */
export function spotOfParticipant(
  states: RoomStates,
  key: string,
  selfClientId: number,
): PresenceSpot | null {
  if (key.startsWith('p-')) {
    const identity = key.slice(2);
    const tabs = peopleFromStates(states, selfClientId).filter(
      (p) => !p.self && presenceIdentity(p) === identity,
    );
    // Their newest tab that leads; their newest tab when none does.
    const leading = tabs.filter((p) => p.leads);
    const [latest] = (leading.length ? leading : tabs).sort((a, b) => b.lastActive - a.lastActive);
    return latest?.spot ?? null;
  }
  if (key.startsWith('a-')) {
    const id = key.slice(2);
    const spots = agentSpotsFromStates(states);
    return spots.get(id) ?? spots.get(agentIdForName(id)) ?? null;
  }
  return null;
}

/**
 * Whether `path` is a page a follow may open: one on this board, or the
 * review queue or the workspaces list (`/`). Presence is whatever a page or
 * agent set, so another board's address, or this one's as a prefix of a
 * longer id, is refused.
 */
function pathOnBoard(workspaceId: string, path: string): boolean {
  const board = `/workspaces/${encodeURIComponent(workspaceId)}`;
  if (path.startsWith(board) && /^(?:[/?]|$)/.test(path.slice(board.length))) return true;
  return /^\/review(?:[/?]|$)/.test(path) || /^\/(?:\?|$)/.test(path);
}

/**
 * Whether `path` is a page the board itself draws — a tab, with a panel,
 * thread or review item on it — so a board page can show it in place
 * rather than load it. A mock, an app door or the review queue is a page of
 * its own.
 */
export function isBoardPagePath(workspaceId: string, path: string): boolean {
  const board = `/workspaces/${encodeURIComponent(workspaceId)}`;
  if (!path.startsWith(board)) return false;
  return /^(?:\/(?:home|tasks|library|activity))?\/?(?:\?.*)?$/.test(path.slice(board.length));
}

/** The address a spot's page opens at. */
export function spotHref(workspaceId: string, spot: PresenceSpot): string {
  const board = `/workspaces/${encodeURIComponent(workspaceId)}`;
  const thread = spot.threadId ? `?thread=${encodeURIComponent(spot.threadId)}` : '';
  if (spot.path && pathOnBoard(workspaceId, spot.path)) return `${spot.path}${thread}`;
  if (spot.surface === 'board' || !spot.docId) return board;
  const id = encodeURIComponent(spot.docId);
  if (spot.surface === 'whiteboard') return `${board}/whiteboards/${id}`;
  if (spot.surface === 'mock') return `${board}/mockups/${id}${thread}`;
  return `${board}/docs/${id}${thread}`;
}

/** One spot as a string, so the same spot is applied once, not per repaint. */
export function spotKey(spot: PresenceSpot): string {
  return JSON.stringify([
    spot.surface,
    spot.docId ?? '',
    spot.blockId ?? '',
    spot.threadId ?? '',
    spot.x ?? '',
    spot.y ?? '',
    spot.quote ?? '',
    spot.path ?? '',
    spot.scroll ?? '',
    (spot as Partial<AgentSpot>).seq ?? '',
    spot.view === undefined ? '' : JSON.stringify(spot.view),
  ]);
}

/**
 * The chips a doc or whiteboard page draws: everybody else in the room, and
 * every agent that has pointed somewhere. The board draws its own (agents
 * from its roster), through the same island and the same keys.
 */
export function roomChips(states: RoomStates, selfClientId: number): PresenceChip[] {
  const byPerson = new Map<string, RoomPerson>();
  for (const p of peopleFromStates(states, selfClientId)) {
    if (p.self) continue;
    const id = presenceIdentity(p);
    const prev = byPerson.get(id);
    if (!prev || p.lastActive >= prev.lastActive) byPerson.set(id, p);
  }
  const chips: PresenceChip[] = [...byPerson.values()]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((p) => {
      const where = p.spot.surface === 'board' ? 'board' : (p.spot.docId ?? p.spot.surface);
      return {
        key: `p-${presenceIdentity(p)}`,
        label: p.name,
        kind: 'person',
        where,
        title: `${p.name} · in ${where}`,
        ...(p.docId ? { docId: p.docId } : {}),
        clientId: p.clientId,
      };
    });
  const agents = [...agentSpotsFromStates(states)].sort(([a], [b]) => a.localeCompare(b));
  for (const [id, spot] of agents) {
    const where = spot.docId ?? spot.surface;
    chips.push({
      key: `a-${id}`,
      label: spot.name,
      kind: 'agent',
      where,
      title: `${spot.name} · pointing in ${where}`,
    });
  }
  return chips;
}
