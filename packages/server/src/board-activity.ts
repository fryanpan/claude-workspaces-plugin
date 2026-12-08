/**
 * When a board last MOVED — the one rule, in the one place both halves of the
 * ready-work clock read it from.
 *
 * The ready-work wake (`ready-nudge.ts`) fires only after a board has been
 * quiet for the idle window, and that quiet is measured by two clocks that
 * have to agree:
 *
 *  - the **in-process** one, fed by `noteActivity` from every store event
 *    this run has seen (`stall-wiring.ts`), which is exact but dies with the
 *    process;
 *  - the **durable** one, read back off the board record, which is what stops
 *    a restart from reporting every board as infinitely idle and firing one
 *    wake per board at every deploy.
 *
 * They used to disagree, and the disagreement silenced the feature. The
 * in-process half filtered events through `isBoardActivity` — which excludes
 * `task.noted`, deliberately, because that is one event per TURN from every
 * agent holding a row and counting it would suppress the wake for exactly as
 * long as a builder keeps talking without moving anything. The durable half
 * was `max(task.updatedAt)` across the board, and `appendNote` bumps
 * `updatedAt`. So the excluded event moved the clock anyway, through the other
 * half, and `lastActivity`'s `Math.max` let the contaminated reading win.
 *
 * The consequence was not a delayed wake, it was no wake at all: any board
 * with one working agent gets a turn-end note every few minutes, so the
 * fifteen-minute window never elapsed. Reproduced 2026-09-12 — a ready row,
 * agent-owned and unblocked, sat ready indefinitely while a note landing on an
 * unrelated row kept the board reading as busy.
 *
 * So the durable clock is now stamped from the SAME predicate, at the store's
 * emit choke point, and kept on the board record. One rule, two readers, and a
 * new event type cannot be counted by one half and ignored by the other.
 */
import { AUTO_ARCHIVE_ACTOR } from './task-auto-archive.ts';
import type { BoardWorkspace, Task } from './tasks.ts';

/**
 * Whether a store event counts as THE BOARD MOVING.
 *
 * Liveness does not: `agent.*` (attached / detached / heartbeat) is the
 * session being there, and `task.noted` is the session ending a turn — one per
 * turn from any agent holding a row, so counting it would suppress the wake for
 * exactly as long as a builder keeps talking without moving anything, which is
 * the state the wake exists to catch.
 *
 * Neither does READING. `review_item.viewed` is a measurement row: a person's
 * browser put an ask on screen, and the board is in exactly the state it was
 * in a moment earlier. Counting it would suppress the ready-work wake for as
 * long as somebody has the board open with unanswered items on it — which is
 * precisely the situation the wake exists to end. Its twin
 * `review_item.answered` is deliberately NOT excluded: an answer is the board
 * moving, and `decision.answered` beside it already counts.
 *
 * Nor does the done-task archive (`task-auto-archive.ts`), named by its actor:
 * it tidies finished rows, and counting it would re-arm the ready-work wake on
 * every board after each sweep. `actorId` is the event's `actor.id`.
 */
export function isBoardActivity(type: string, actorId?: string): boolean {
  if (actorId === AUTO_ARCHIVE_ACTOR.id) return false;
  return !type.startsWith('agent.') && type !== 'task.noted' && type !== 'review_item.viewed';
}

/** The `actor.id` an event carries, for `isBoardActivity`. */
export function eventActorId(event: object): string | undefined {
  const actor = (event as { actor?: { id?: unknown } }).actor;
  return typeof actor?.id === 'string' ? actor.id : undefined;
}

/**
 * The durable reading: when this board last moved, as far as anything that
 * survives a restart can tell.
 *
 * `lastBoardActivityAt` is the stamped answer and is authoritative whenever it
 * is present, which after a hydrate is always: `hydrateTasksFromDisk` seeds a
 * board record that predates the field from this same reduce, once, before
 * anything can land on it.
 *
 * The reduce survives here as the floor for the one case that seeding cannot
 * reach — a board with no tasks at all, whose reduce is 0 anyway. It is the
 * reading this function replaces and it is contaminated by turn-end notes,
 * which is the whole defect; the seed is what stops an existing board from
 * living on it. Waiting instead for the first admitted event would have left
 * exactly the boards this was fixed for — the ones whose only traffic is
 * notes — on the broken reading indefinitely.
 */
export function lastBoardActivityAt(workspace: BoardWorkspace, tasks: readonly Task[]): number {
  if (workspace.lastBoardActivityAt !== undefined) return workspace.lastBoardActivityAt;
  return tasks.reduce((max, t) => Math.max(max, t.updatedAt, t.createdAt), 0);
}
