/**
 * Whether the agent a task was just given to will hear about it.
 *
 * `task.assigned` and `task.created` go out on the board's event stream. A
 * frame is kept for a reconnecting stream for ten minutes
 * (`REPLAY_MAX_AGE_MS`) and is not queued anywhere durable: comments and
 * voice requests have a queue per agent, assignments do not. So an agent
 * hears of its new task in two cases: its stream on this board is open, or it
 * is an attached agent whose session is coming back.
 *
 * "Coming back" uses the rule that decides a lead seat is abandoned
 * (`LEAD_SEAT_STALE_MS`): off the wire, and no heartbeat or tool call inside
 * the window. An idle agent holds its stream open, so it is never stale.
 *
 * The window is not the ten minutes of replay, because the two measure from
 * different moments. Replay counts from the assignment. The clocks here move
 * on a tool call, so an agent that has sat idle for half an hour and is
 * reconnecting right now reads thirty minutes old and will still get the
 * frame. The cost is an agent that closed under 45 minutes ago and stays
 * closed past the replay: nobody is warned about that one.
 *
 * The answer is words for the caller. The write goes through either way.
 *
 * Every sentence is decided from THIS board's attachments and members. An
 * agent known only on another board reads the same as a name nobody has, so
 * the answer tells a caller nothing about other boards.
 */
import { agentIdCandidates } from '@claude-workspaces/core';
import type { DeclaredOwnerKind } from '@claude-workspaces/core/task-wire';
import { describeGap } from './task-agents.ts';
import { GENERIC_ASSIGNEE, HUMAN_ASSIGNEE, attachedAgentResolver } from './task-owner.ts';

/** One attached agent, as far as this question needs it. */
export interface ReachAttachment {
  agentId: string;
  lastHeartbeat: number;
  lastToolCallAt: number;
}

export interface AssigneeReachDeps {
  attachments(workspaceId: string): ReachAttachment[];
  /** This agent's own event stream is open on this board. */
  listening(workspaceId: string, agentId: string): boolean;
  /** The surviving roster id behind a name, an old name or an id. */
  resolveAgentId(idOrName: string): string | null;
  /** The owner, or a member of this board, goes by this name, id or email. */
  isPerson(workspaceId: string, name: string): boolean;
  leadAgentId(workspaceId: string): string | undefined;
  /** How long off the wire and unseen before an agent counts as gone. */
  staleAfterMs(): number;
  now(): number;
}

export interface Handover {
  workspaceId: string;
  assignee: string;
  /** What the row records its owner as, when anybody said. */
  assigneeKind?: DeclaredOwnerKind | undefined;
  /** A `decision` waits on a person's Home queue, not on an event. */
  needs?: string | undefined;
  /** Who made the write. Giving a task to yourself needs no telling. */
  author?: { id?: string; name?: string } | null | undefined;
}

/** The rule with its server already behind it, as a route calls it: the row as
 *  it now stands, and who wrote it. */
export type AssigneeWarningFor = (
  task: Pick<Handover, 'workspaceId' | 'assignee' | 'assigneeKind' | 'needs'>,
  author: Handover['author'],
) => string | undefined;

/** The warning to answer the caller with, or undefined when there is none. */
export function assigneeWarning(h: Handover, deps: AssigneeReachDeps): string | undefined {
  const { workspaceId, author } = h;
  const name = h.assignee.trim();
  const lower = name.toLowerCase();
  if (lower === '' || lower === GENERIC_ASSIGNEE || lower === HUMAN_ASSIGNEE) return undefined;
  if (h.assigneeKind === 'person') return undefined;

  const canonical = (id: string): string => deps.resolveAgentId(id) ?? id;
  const rosterId = deps.resolveAgentId(name);
  const isThem = (id: string): boolean =>
    id === name || (rosterId !== null && canonical(id) === rosterId);
  if (author?.name?.trim().toLowerCase() === lower) return undefined;
  if (author?.id && isThem(author.id)) return undefined;

  const attachments = deps.attachments(workspaceId);
  const byName = attachedAgentResolver(attachments)(name);
  const theirs = attachments.filter((a) => a === byName || isThem(a.agentId));
  // A session can hold this board's stream without an attachment, and the
  // frame reaches it all the same.
  const ids = new Set([...theirs.map((a) => a.agentId), ...agentIdCandidates(name)]);
  if (rosterId !== null) ids.add(rosterId);
  for (const id of ids) if (deps.listening(workspaceId, id)) return undefined;

  if (theirs.length > 0) {
    const seen = Math.max(...theirs.map((a) => Math.max(a.lastHeartbeat, a.lastToolCallAt)));
    const goneMs = deps.now() - seen;
    if (goneMs < deps.staleAfterMs()) return undefined;
    return (
      `"${name}" has no open connection to this board and was last seen ${describeGap(goneMs)} ago, ` +
      'so it has probably not been told about this task. Message that agent directly, or have ' +
      'it attach to this board again.'
    );
  }
  if (deps.isPerson(workspaceId, name)) return undefined;
  const lead = deps.leadAgentId(workspaceId);
  if (h.assigneeKind === 'agent' || (lead !== undefined && isThem(lead))) {
    return (
      `"${name}" is not attached to this board, so it has not been told about this task. ` +
      'Message that agent directly, or have it attach to this board.'
    );
  }
  // Only a person answers a decision, so an undeclared name on one is a person.
  if (h.needs === 'decision') return undefined;
  return (
    `This board does not know the name "${name}": no agent attached here and no member goes by ` +
    'it, so nobody has been told about this task. If it is an agent, message it directly or ' +
    "have it attach to this board. If it is a person, say so with assigneeKind: 'person'."
  );
}
