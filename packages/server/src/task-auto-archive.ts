/**
 * Done work leaves the board by itself.
 *
 * A task that has been `done` for `DONE_ARCHIVE_DELAY_MS` is archived the same
 * way `archive_task` archives it: three soft-delete fields, the reason
 * `auto: done`, and `unarchive_task` puts it back. On the two boards measured
 * when this was built, 978 of the 1,269 rows on the task page were finished
 * work nobody had archived.
 *
 * It runs on a clock rather than on the transition, so a close pays nothing
 * extra and a reopen inside the delay simply means the row is no longer a
 * candidate. The clock reads `transitions` for when the row last went done.
 *
 * A done row a person restored stays too, until it goes done again: the
 * restore is the decision, and the next pass must not undo it.
 *
 * Three more kinds of done row stay where they are:
 *
 *  - one with a review item nobody has answered, held ones included. An item
 *    on a done task is already off the owner's queue, so the row on the board
 *    is the only place it is still visible.
 *  - one with an open thread on its own `task:<id>` doc, for the same reason.
 *  - a schedule rule. Its status is not what produces its work, and archiving
 *    it would hide the thing that files the next run.
 *
 * Goal rows are left alone too: archiving a band cascades onto its tasks,
 * which is a decision for a person. So is a schedule INSTANCE
 * (`recurrenceOf`): the rule dates an after-completion run and its run record
 * from the instance, and an archive would move both.
 *
 * Each pass archives at most `AUTO_ARCHIVE_MAX_PER_TICK` rows and yields the
 * loop when its slice runs long, so the first pass on an old board (about a
 * thousand done rows in prod) is spread over many ticks, not one stall.
 */
import { type TaskReviewItem, isReviewItemOpen, reviewWithdrawn } from '@claude-workspaces/core';
import type { Task } from '@claude-workspaces/core/task-wire';
import { backgroundPasses, timeSlice } from './event-loop.ts';
import { isArchived } from './task-fields.ts';
import { isGoalRow } from './task-helpers.ts';
import type { BoardWorkspace, ReviewStateCounts, SetAssigneeResult } from './tasks.ts';

/** How long a task stays on the board after it goes done. A day: long enough
 *  for its owner to see it land, short enough that the page stays current. */
export const DONE_ARCHIVE_DELAY_MS = 24 * 60 * 60 * 1000;

/** How often the sweep looks. The delay is a day, so ten minutes late is
 *  nothing. */
export const AUTO_ARCHIVE_TICK_MS = 10 * 60 * 1000;

/** The most rows one pass archives. The rest wait for the next tick. */
export const AUTO_ARCHIVE_MAX_PER_TICK = 50;

/** The reason the board and the audit trail show for an automatic archive. */
export const AUTO_ARCHIVE_REASON = 'auto: done';

/** Who the archive is attributed to. Also how the event fan-out recognises an
 *  automatic archive and keeps it off agent streams (server.ts). */
export const AUTO_ARCHIVE_ACTOR = {
  id: 'agent-workspaces-auto-archive',
  name: 'Claude Workspaces Auto-archive',
  kind: 'agent',
} as const;

/** What the sweep reads and writes. `TaskStore` satisfies the store half. */
export interface AutoArchiveDeps {
  listWorkspaces(): BoardWorkspace[];
  listTasks(workspaceId: string): Task[];
  /** For `unreadable`: a row whose items cannot be parsed is kept. */
  reviewState(taskId: string): ReviewStateCounts | undefined;
  /** Every item on the ticket, the legacy decision included. */
  listReviewItems(taskId: string): TaskReviewItem[];
  archiveTask(
    taskId: string,
    opts: { actor: { id: string; name: string; kind?: string }; reason?: string },
  ): SetAssigneeResult;
  /** How many open threads the task's own body doc holds. Must not make the
   *  doc resident: `DocStore.peekThreads` is the reader. */
  openThreadCount(taskId: string): number;
  now?: () => number;
  delayMs?: number;
  maxPerTick?: number;
  report?: (message: string) => void;
}

/** When the row last moved to done: the newest `done` transition, or its last
 *  update when it carries none (a row imported as done). */
export function doneSince(task: Task): number {
  for (let i = task.transitions.length - 1; i >= 0; i--) {
    const t = task.transitions[i];
    if (t?.to === 'done') return t.ts;
  }
  return task.updatedAt;
}

/** Why a done row is kept, or `undefined` when it may be archived now. */
export function keepReason(
  task: Task,
  now: number,
  delayMs: number,
  deps: Pick<AutoArchiveDeps, 'reviewState' | 'listReviewItems' | 'openThreadCount'>,
): string | undefined {
  if (task.status !== 'done' || isArchived(task)) return 'not done';
  if (isGoalRow(task)) return 'goal row';
  if (task.schedule) return 'schedule';
  if (task.recurrenceOf) return 'schedule instance';
  // A person restored it and it has not moved since (a transition clears the
  // mark): that is their call to keep it.
  if (task.restoredAt !== undefined) return 'restored';
  if (now - doneSince(task) < delayMs) return 'too recent';
  // Threads first: an open one keeps the row, and when there is none the
  // review read below finds its thread-ask count without decoding the doc.
  if (deps.openThreadCount(task.id) > 0) return 'open thread';
  const review = deps.reviewState(task.id);
  if (!review) return 'not found';
  if (review.unreadable > 0) return 'review item';
  // Unanswered in ANY state: on the queue, held, still being judged, or
  // waiting on its filer after the reader asked back.
  const unanswered = deps
    .listReviewItems(task.id)
    .some((item) => isReviewItemOpen(item) && !reviewWithdrawn(item.review));
  if (unanswered) return 'review item';
  return undefined;
}

/** The sweep. One per server; constructed directly in a unit test. */
export class DoneTaskArchiver {
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly now: () => number;
  private readonly delayMs: number;
  private readonly report: (message: string) => void;
  private readonly maxPerTick: number;
  private running = false;

  constructor(private readonly deps: AutoArchiveDeps) {
    this.maxPerTick = deps.maxPerTick ?? AUTO_ARCHIVE_MAX_PER_TICK;
    this.now = deps.now ?? Date.now;
    this.delayMs = deps.delayMs ?? DONE_ARCHIVE_DELAY_MS;
    this.report = deps.report ?? ((message) => console.error(message));
  }

  /** One pass over every board, at most `AUTO_ARCHIVE_MAX_PER_TICK` archives.
   *  Returns the ids it archived. Never rejects: it runs on a timer, and one
   *  unreadable row must not stop the rest. A pass already running makes a
   *  second call return empty. */
  async tick(): Promise<string[]> {
    if (this.running) return [];
    this.running = true;
    try {
      return await this.pass();
    } finally {
      this.running = false;
    }
  }

  private async pass(): Promise<string[]> {
    const archived: string[] = [];
    const now = this.now();
    const slice = timeSlice();
    let boards: BoardWorkspace[];
    try {
      boards = this.deps.listWorkspaces();
    } catch (err) {
      this.report(`[auto-archive] could not read the boards: ${String(err)}`);
      return archived;
    }
    for (const board of boards) {
      for (const task of this.deps.listTasks(board.id)) {
        if (archived.length >= this.maxPerTick) return archived;
        await slice.yieldIfDue();
        try {
          if (keepReason(task, now, this.delayMs, this.deps) !== undefined) continue;
          const res = this.deps.archiveTask(task.id, {
            actor: AUTO_ARCHIVE_ACTOR,
            reason: AUTO_ARCHIVE_REASON,
          });
          if (res.ok && res.changed) archived.push(task.id);
        } catch (err) {
          this.report(`[auto-archive] ${task.id} failed: ${String(err)}`);
        }
      }
    }
    return archived;
  }

  start(tickMs: number = AUTO_ARCHIVE_TICK_MS): void {
    if (this.timer) return;
    this.timer = setInterval(() => backgroundPasses.run('auto-archive', () => this.tick()), tickMs);
    this.timer.unref?.();
  }

  /** Idempotent, like the scheduler's. */
  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }
}
