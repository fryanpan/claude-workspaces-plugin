/**
 * One board as the ready-work nudger reads it (`readyWorkSnapshot`), lifted
 * out of `stall-wiring.ts` whole. `createStallWiring` builds it and hands it
 * to the `ReadyWorkNudger` it constructs.
 */

import { lastBoardActivityAt } from './board-activity.ts';
import { evaluateReadyWork } from './ready-gate.ts';
import { type ReadyWorkSnapshot } from './ready-nudge.ts';
import type { StallWiringContext } from './stall-wiring-context.ts';
import { buildQueue } from './task-queue.ts';
import { type BoardWorkspace, DEFAULT_PARALLELISM_CAP } from './tasks.ts';

/** The slice of the wiring's context the ready snapshot reads. */
export type ReadyWorkSnapshotContext = Pick<
  StallWiringContext,
  'taskStore' | 'taskProjection' | 'parallelismCapView' | 'capSummary'
>;

export function createReadyWorkSnapshot(
  ctx: ReadyWorkSnapshotContext,
): (workspace: BoardWorkspace) => ReadyWorkSnapshot {
  const { taskStore, taskProjection, parallelismCapView, capSummary } = ctx;
  /**
   * One board as the nudger reads it: who to wake, whether to wake them at
   * all, what is ready, WHAT THE PASS EXAMINED TO SAY SO, and when the board
   * last moved.
   *
   * The candidate set is the SAME computation `next_tasks` serves —
   * `buildQueue` — rather than a second reading of the same rules, and it is
   * now asked with `includeBlocked` so the gate sees every open row it is
   * deciding about. That is what makes `considered` a real denominator: a
   * pre-filtered list can only ever report the rows that survived it, so an
   * empty `ready` would read as an empty board rather than as a board whose
   * rows are all waiting on somebody.
   *
   * Which rows survive is `evaluateReadyWork`'s call — see `ready-gate.ts` for
   * why every one of those conditions is dependency state and none of them is
   * a clock. Two things stay here because they need the store:
   *
   *  - `ownerKind`, from the projection's roster reader, so the answer is the
   *    one the board draws rather than a guess from the assignee's name.
   *  - `reviewState`, which reports open questions AND unparseable ones
   *    separately. `listReviewItems` drops a corrupt row rather than throwing,
   *    so without the second number a ticket nobody can read is indistinguish-
   *    able from a ticket with nothing outstanding — and this is the one
   *    caller that ACTS on the difference.
   *
   * Nothing here has to filter out deliberately-deferred rows. Parking moves
   * a row to `triage` and `buildQueue` never lists triage, so a park is
   * invisible to this wake by construction rather than by a second rule that
   * could drift from the one `next_tasks` follows.
   */
  const readyWorkSnapshot = (workspace: BoardWorkspace): ReadyWorkSnapshot => {
    const tasks = taskStore.listTasks(workspace.id);
    const byId = new Map(tasks.map((t) => [t.id, t]));
    const ownerKindOf = taskProjection.ownerKindReader(workspace.id);
    const verdict = evaluateReadyWork(
      // `goalRows` is what tells the gate which BANDS have been agreed to; a
      // row under a band still in triage is held (`goal-triage`) rather than
      // dropped, so the pass can report it instead of going quiet about it.
      buildQueue(tasks, workspace.goals, {
        includeBlocked: true,
        goalRows: taskStore.listGoalRows(workspace.id),
      }),
      {
        ownerKind: (id) => {
          const task = byId.get(id);
          // Impossible as long as the rows come from the list above, and it
          // throws rather than defaulting anyway: a default here would be a
          // guess about who owns a row, which is the one thing the gate must
          // never make up. The gate turns the throw into an undetermined row.
          if (!task) throw new Error(`no such task: ${id}`);
          return ownerKindOf(task);
        },
        reviewState: (id) => {
          const state = taskStore.reviewState(id);
          if (!state) throw new Error(`no such task: ${id}`);
          return state;
        },
      },
    );
    // The parallelism cap trims the READY set on top of the dependency
    // gate's own verdict, never inside it: `evaluateReadyWork` reasons about
    // one row at a time, and how many builders the board may run at once is
    // a fact about the WHOLE BOARD, not something any row carries (see the
    // module doc on `HoldReason` in ready-gate.ts). Priority order is
    // `verdict.ready`'s own, so trimming to `available` slots keeps exactly
    // the top-ranked rows a lead would actually be told to dispatch.
    const capView = parallelismCapView(workspace.id);
    const available = capView?.free ?? DEFAULT_PARALLELISM_CAP;
    const ready = verdict.ready.slice(0, available);
    // The rows the cap cut, not just how many: the immediate person-wake asks
    // whether ONE named row became dispatchable, and a board at its cap has an
    // empty `ready` and a perfectly ready row. See `capacityTrimmed`.
    const capacityTrimmed = verdict.ready.slice(available);
    const capacityHeld = capacityTrimmed.length;
    return {
      workspaceId: workspace.id,
      ...(workspace.leadAgentId !== undefined ? { leadAgentId: workspace.leadAgentId } : {}),
      retired: workspace.retiredAt !== undefined,
      ready,
      considered: verdict.considered,
      held: verdict.held,
      ...(capacityHeld > 0 ? { capacityHeld, capacityTrimmed } : {}),
      ...(capView ? { parallelismCap: capSummary(capView) } : {}),
      undetermined: verdict.undetermined,
      // The store's durable half of the idle clock. Survives a restart, which
      // the in-process observations cannot — see ready-nudge.ts. Read off the
      // board's own stamp rather than reduced from `task.updatedAt`: a
      // turn-end note bumps `updatedAt` and is excluded from board activity,
      // so the derived reading counted exactly what the filter exists to
      // ignore and kept this wake silent on every busy board
      // (`board-activity.ts`).
      lastActivityAt: lastBoardActivityAt(workspace, tasks),
    };
  };
  return readyWorkSnapshot;
}
