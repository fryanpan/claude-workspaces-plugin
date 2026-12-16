/**
 * Builder dispatches as the board reads them: the registry of open
 * dispatches, the builders' closing reports, the subscription that closes a
 * dispatch when its row is done, and the one view of each board's
 * parallelism cap that every reader shares.
 *
 * Lifted verbatim out of `createServer`, which composes it.
 */
import { DispatchRegistry } from './dispatch-registry.ts';
import { DispatchReportStore } from './dispatch-reports.ts';
import type { ServerOptions } from './server-options.ts';
import { DEFAULT_PARALLELISM_CAP, type ParallelismCapChange, type TaskStore } from './tasks.ts';

export interface DispatchWiringContext {
  dataDir: string;
  taskStore: TaskStore;
  opts: Pick<ServerOptions, 'dispatchWatchFactory'>;
}

/** Build the registry, the reports and the cap view, once per server. */
export function wireDispatches(ctx: DispatchWiringContext) {
  const { dataDir, taskStore, opts } = ctx;
  // Which builder worktrees are working which tasks — the witness that keeps
  // the stall loop from waking a lead over a row whose builder is busy in a
  // checkout the board cannot see. See dispatch-registry.ts.
  //
  // A dispatch on a task that is `done` or archived is over, whatever the
  // registry's own evidence says — the builder's checkout often lingers on
  // disk after its PR merges, so the path check alone kept counting slots
  // for finished work (board, 2026-08-31: `inUse 12 / free 0`, all twelve
  // holders done). The predicate is handed to the registry rather than
  // applied here so EVERY reader — the cap view, the dispatch refusal, the
  // stall gate's watching set, `/api/dispatches` — sees the same pruned set;
  // a task the store cannot find is left to the workspace join below, which
  // cannot attribute it to a board and so never counts it.
  const dispatches = new DispatchRegistry({
    dataDir,
    isTaskOver: (taskId) => {
      const task = taskStore.getTask(taskId);
      return task !== undefined && (task.status === 'done' || task.archivedAt !== undefined);
    },
    ...(opts.dispatchWatchFactory !== undefined ? { watchFactory: opts.dispatchWatchFactory } : {}),
  });
  if (dispatches.loadError) {
    console.error(`[dispatch] ${dispatches.loadError}`);
  }
  if (dispatches.prunedAtBoot.length > 0) {
    console.log(
      `[dispatch] closed ${dispatches.prunedAtBoot.length} stale dispatch(es) at boot: ${dispatches.prunedAtBoot.join(', ')}`,
    );
  }
  // The other end of a dispatch: the builder's one closing report, kept
  // against the TASK so it outlives the lane. `taskStore` is the sink, so a
  // first report rides the ordinary store fan-out and reaches the lead's
  // attached session; a repeat builds no event at all (dispatch-reports.ts).
  // The done-when reader is what lets a report that skips a line be refused by
  // that line's NAME rather than by a count.
  const dispatchReports = new DispatchReportStore({
    dataDir,
    sink: taskStore,
    doneWhenLinesOf: (taskId) =>
      (taskStore.getTask(taskId)?.doneWhen ?? []).map((line) => ({ id: line.id, text: line.text })),
  });
  if (dispatchReports.loadError) {
    console.error(`[dispatch] ${dispatchReports.loadError}`);
  }
  // The row reaching `done` or the archive IS the dispatch's terminal
  // statement — the registry hears it here, so a builder that never sent
  // `close_dispatch` (an older bundle, a crash after the merge) cannot leave
  // its slot held. Prune-on-read above would catch it eventually; this
  // catches it at the moment the board learns.
  taskStore.onEvent((ev) => {
    if ((ev.type === 'task.transitioned' && ev.to === 'done') || ev.type === 'task.archived') {
      dispatches.close(ev.taskId);
    }
  });

  /**
   * Every OPEN dispatch whose task belongs to `workspaceId`, excluding
   * `excludeTaskId` — pass the dispatch's own task there when checking
   * whether IT would push the board over its cap, since re-registering the
   * same task replaces its slot rather than taking a second one.
   *
   * `dispatches` is one registry for the whole server (task ids are unique
   * across boards), so this is the join back to "which board" every caller
   * that wants a per-workspace count needs. A dispatch for a task the store
   * no longer has (soft-deleted, or a stale record from before a restart)
   * cannot be attributed to any board and is silently excluded — the same
   * "coordination state, not user content" posture dispatch-registry.ts
   * already takes with a vanished worktree.
   */
  const dispatchesInWorkspace = (
    workspaceId: string,
    excludeTaskId?: string,
  ): ReturnType<typeof dispatches.list> =>
    dispatches
      .list()
      .filter(
        (d) =>
          d.taskId !== excludeTaskId && taskStore.getTask(d.taskId)?.workspaceId === workspaceId,
      );

  /**
   * The board's parallelism cap as every reader sees it: the number, whether
   * it is the shipped default, how many slots are spent and by whom, and how
   * many are free. ONE builder for the settings route, the cap route, the
   * dispatch refusal, the workspace read and the two nudges — so "in use"
   * cannot mean open dispatches on one surface and in-progress rows on
   * another. A slot is an OPEN DISPATCH (`register_dispatch`): a builder the
   * lead never registered holds none, which is why the lead skill makes
   * registering the dispatch rule rather than a courtesy.
   *
   * Holders carry the task id, its title and the agent's display name — all
   * workspace content, visible to every member by the board's own rule — and
   * never the worktree path, which is host-machine fact (`/api/dispatches`
   * has a visitor check for exactly that; this view is served without one).
   * `undefined` for a board that does not exist.
   */
  const parallelismCapView = (
    workspaceId: string,
    excludeTaskId?: string,
  ):
    | {
        cap: number;
        isDefault: boolean;
        default: number;
        inUse: number;
        free: number;
        holders: Array<{ taskId: string; title?: string; agentName?: string }>;
        /** Who last moved the cap, when, from what — absent until somebody has. */
        lastChange?: ParallelismCapChange;
      }
    | undefined => {
    const read = taskStore.parallelismCap(workspaceId);
    if (!read) return undefined;
    const holders = dispatchesInWorkspace(workspaceId, excludeTaskId).map((d) => {
      const title = taskStore.getTask(d.taskId)?.title;
      return {
        taskId: d.taskId,
        ...(title !== undefined ? { title } : {}),
        ...(d.agentName !== undefined ? { agentName: d.agentName } : {}),
      };
    });
    return {
      cap: read.value,
      isDefault: read.isDefault,
      default: DEFAULT_PARALLELISM_CAP,
      inUse: holders.length,
      free: Math.max(0, read.value - holders.length),
      holders,
      ...(read.lastChange !== undefined ? { lastChange: read.lastChange } : {}),
    };
  };
  /**
   * The cap as a wake names it: the number and, once somebody has moved it,
   * who, when and from what. Both nudgers put this beside the rows they hold
   * for the cap, so "held for the parallelism cap" and "set by X 2h ago" land
   * in the same sentence rather than sending the lead to find out.
   */
  const capSummary = (read: {
    cap?: number;
    value?: number;
    lastChange?: ParallelismCapChange;
  }): { value: number; lastChange?: ParallelismCapChange } => ({
    value: read.cap ?? read.value ?? DEFAULT_PARALLELISM_CAP,
    ...(read.lastChange !== undefined ? { lastChange: read.lastChange } : {}),
  });

  /** One sentence naming who holds the slots, for a refusal or a note. */
  const holdersClause = (
    holders: ReadonlyArray<{ taskId: string; title?: string; agentName?: string }>,
  ): string =>
    holders
      .map(
        (h) =>
          `${h.agentName ?? 'an unnamed agent'} on ${h.title !== undefined ? `"${h.title}"` : h.taskId}`,
      )
      .join(', ');

  return {
    dispatches,
    dispatchReports,
    parallelismCapView,
    capSummary,
    holdersClause,
  };
}
