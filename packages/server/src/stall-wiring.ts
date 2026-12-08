/**
 * The stall / ready-work wiring: one documented subsystem
 * (docs/architecture/stall-detection.md) lifted whole out of `createServer`.
 *
 * What is here is everything between the board and the two nudgers — the two
 * per-board snapshots (`readyWorkSnapshot`, `stallSnapshot` and the
 * `stallVerdict` under it), the held-item walk over comment-borne asks, the
 * lead-presence monitor, both `Nudger` objects, the store subscription that
 * feeds the ready clock, and the comment-queue bridge that puts a live doc's
 * comments on the board channel. They moved together because they are one
 * reading: every one of them answers "is this board moving, and who has to be
 * told", and the snapshots exist only to be handed to the nudgers.
 *
 * The context is explicit, the same shape `routes/task-routes-context.ts`
 * uses. One of its members is a FUNCTION rather than a value —
 * `reviseCallFor` — because the review gate is built further down
 * `createServer` than this wiring is, and is only ever called from a request
 * or an event. Passing it as a function is what keeps the caller's
 * declaration order free: reordering `createServer` to hoist the gate would
 * move code whose position is load-bearing (it needs `resolveWorkspaceForDoc`
 * and the projection, and says so where it is built).
 *
 * `boardsForDoc` and `backTargetFor` were thunks for the same reason until
 * they moved into `board-membership.ts`, which `createServer` now composes
 * above this wiring. They arrive as plain values.
 *
 * `createStallWiring` has one side effect beyond building objects: it installs
 * `sse.onAgentStreams`, because a lead's own stream opening is what makes the
 * board deliverable and it emits no store event. Neither nudger is STARTED
 * here — `createServer` arms them once the listener is up.
 */
import { join } from 'node:path';
import {
  type WebhookPayload,
  agentIdCandidates,
  attachmentIdOf,
  isReviewPayloadGated,
  isReviewPayloadHeld,
  pendingDeclaration,
  reviewAnswered,
} from '@claude-workspaces/core';
import { ListeningAnnouncer } from './agent-listening.ts';
import type { AgentWatches } from './agent-watches.ts';
import { type AnsweredAsk, type Lift, liftOf } from './blockage-lift.ts';
import { eventActorId, lastBoardActivityAt } from './board-activity.ts';
import { commentOfEvent, handedToAgent, recordDelivery } from './comment-receipt.ts';
import type { DispatchRegistry } from './dispatch-registry.ts';
import { BOARD_FEEDBACK_DOC_ID } from './doc-ids.ts';
import type { DocStore, ThreadsAhead } from './doc-store.ts';
import { changedFilesInWorktree, changedFilesInWorktreeAsync } from './git-diff.ts';
import { taskDeepLink } from './home-brief.ts';
import type { HomeFeedEscalation } from './home-feed.ts';
import type { RemoteBoardView } from './home-remotes.ts';
import { KEEP_MOVING_VERDICTS_FILENAME, KeepMovingRecorder } from './keep-moving-verdict.ts';
import type { ReviewItemRow } from './keep-moving.ts';
import { createLeadPresenceMonitor } from './lead-presence.ts';
import { evaluateReadyWork } from './ready-gate.ts';
import {
  READY_IDLE_DEFAULT_MS,
  READY_NUDGE_STAMP_FILENAME,
  ReadyWorkNudger,
  type ReadyWorkSnapshot,
  isBoardActivity,
} from './ready-nudge.ts';
import { RemoteEscalations } from './remote-escalations.ts';
import { REVIEW_GATE_RELEASE_MS, type ReviewGateAddress } from './review-gate.ts';
import {
  DONE_WHEN_READY_TOLD_FILENAME,
  DoneWhenReadyNudger,
} from './review-items/done-when-ready.ts';
import { isReviewItemOnQueue, pendingQuestionOf } from './review-items/queries.ts';
import type { SseBus } from './sse.ts';
import {
  STALL_ESCALATION_ACTOR,
  StallEscalations,
  type TeamLeadReach,
} from './stall-escalation.ts';
import { WaitingUnfiledEscalations } from './waiting-unfiled-escalation.ts';
import { noteClocks as buildNoteClocks, ownerNamesFrom } from './waiting-unfiled.ts';

/**
 * How far apart a note's own timestamp and the `updatedAt` its arrival
 * stamped may be and still be ONE action. The note carries the poster's clock
 * and the stamp the store's, so they differ by the request's flight time.
 * Five seconds, the same number and the same argument as
 * `EVENT_TICK_EPSILON_MS` in `keep-moving.ts`.
 */
const NOTE_STAMP_EPSILON_MS = 5_000;
import { SlowCommentWatch } from './slow-comments.ts';
import {
  type AskedBackRow,
  HELD_ITEM_DEFAULT_MS,
  type HeldItemInput,
  STALL_QUIET_DEFAULT_MS,
  type StallVerdict,
  evaluateStalls,
  overdueAskedBack,
  overdueHeldItems,
} from './stall-gate.ts';
import { STALL_NUDGE_STAMP_FILENAME, StallNudger, type StallSnapshot } from './stall-nudge.ts';
import { type TaskProjection, taskBodyDocId, taskIdOfBodyDoc } from './task-projection.ts';
import { buildQueue } from './task-queue.ts';
import {
  type BoardWorkspace,
  DEFAULT_PARALLELISM_CAP,
  LEGACY_REVIEW_ITEM_ID,
  type ParallelismCapChange,
  type Task,
  type TaskStore,
} from './tasks.ts';
import { type ChangedWork, collectUngatedUiRows } from './ui-review-gate.ts';
import {
  UNANSWERED_THREAD_DEFAULT_MS,
  type UnansweredThreadInput,
  overdueUnansweredThreads,
  personAwaitingReply,
} from './unanswered-thread.ts';

/** The cap as a wake names it — `capSummary`'s answer, built in
 *  `createServer` so every reader of the number shares one spelling. */
export interface CapSummary {
  value: number;
  lastChange?: ParallelismCapChange;
}

/** The board's parallelism cap as `parallelismCapView` reports it. Only
 *  `free` and the fields `capSummary` reads are used here; the rest is passed
 *  straight through so the caller need not build a second, narrower view. */
export interface ParallelismCapRead {
  cap: number;
  isDefault: boolean;
  default: number;
  inUse: number;
  free: number;
  holders: Array<{ taskId: string; title?: string; agentName?: string }>;
  lastChange?: ParallelismCapChange;
}

/**
 * The moments the board's OWN escalation writes stamped on a row: its item's
 * filing, each revision of it, its withdrawal. `stallSnapshot` reads these to
 * keep those writes from counting as the row moving (see the `updatedAt`
 * note there), and it is the actor NAME that identifies them, because that
 * is the only mark a review item keeps of who wrote it.
 */
function escalationWroteAt(task: Task): Set<number> {
  const at = new Set<number>();
  for (const item of task.reviews ?? []) {
    if (item.createdBy === STALL_ESCALATION_ACTOR.name) at.add(item.createdAt);
    for (const rev of item.revisions ?? []) {
      if (rev.by === STALL_ESCALATION_ACTOR.name) at.add(rev.at);
    }
    if (
      item.review.withdrawnAt !== undefined &&
      item.review.withdrawnBy === STALL_ESCALATION_ACTOR.name
    ) {
      at.add(item.review.withdrawnAt);
    }
  }
  return at;
}

/** The long-lived collaborators this subsystem reads, plus the tuning knobs
 *  `ServerOptions` carries for it. Built once per server. */
export interface StallWiringContext {
  /** The board task store — workspaces, rows, review state, the held items. */
  taskStore: TaskStore;
  /** The ydoc projection: the roster reader both snapshots ask who owns a
   *  row, and the refresh a task comment needs to move its count. */
  taskProjection: TaskProjection;
  /** Doc store — read for a row's discussion and for the docs it links. */
  docStore: DocStore;
  /** The stream board: who can be reached, and where a wake is sent. */
  sse: SseBus;
  /** Open builder dispatches — the witness that keeps the loop from waking a
   *  lead over a row whose builder is busy in a checkout the board cannot
   *  see. */
  dispatches: DispatchRegistry;
  /** Durable per-agent watch sets — the addressees of a queued comment. */
  agentWatches: AgentWatches;
  /** Where both nudgers' stamp files live. */
  dataDir: string;

  /** The board's cap, holders and free slots. `undefined` for a board that
   *  does not exist. */
  parallelismCapView: (
    workspaceId: string,
    excludeTaskId?: string,
  ) => ParallelismCapRead | undefined;
  /** The cap as a wake names it. */
  capSummary: (read: {
    cap?: number;
    value?: number;
    lastChange?: ParallelismCapChange;
  }) => CapSummary;

  /** Every board a doc's discussion actually reaches —
   *  `board-membership.ts`, composed above this wiring. */
  boardsForDoc: (docId: string) => Set<string>;
  /** The board that owns the shared product-feedback doc, if one matches
   *  (`feedback-owner.ts`). Its lead hears that doc's comments with no watch. */
  feedbackOwnerBoard: () => string | null;
  /** The board a doc belongs back to, for the lead-presence monitor. Same
   *  module, same reason it can be a value. */
  backTargetFor: (docId: string, attachmentId?: string) => { id: string; name: string } | null;
  /** The paste-ready call that ends a hold, per surface — the review gate's
   *  own spelling, so the lead's report cannot name a different verb from
   *  the one the filer was told to call. Same reason it is a function: the
   *  gate is built below this wiring. */
  reviseCallFor: (address: ReviewGateAddress) => string;
  /** Put a hold nobody revised on the reader's queue as filed — the gate's
   *  own write and announce, so a released item reaches the queue exactly as
   *  a passed one does. A function for the same reason as `reviseCallFor`.
   *  Returns whether it released the item. */
  releaseUnrevisedHold: (item: HeldItemInput) => boolean;
  /** The server's public base, so a done-when ready nudge carries a link the
   *  agent can hand on. Absent → the link is the board-relative path. */
  externalBaseUrl?: () => string;

  /** Idle time before the ready-work wake fires (ms). */
  readyNudgeIdleMs?: number;
  /** Quiet time before a row is a stall finding (ms). */
  stallNudgeQuietMs?: number;
  /** The clock the stall pass judges quiet against. Unset → `Date.now`. */
  stallNow?: () => number;
  /** How long a dispatched, in-progress row may go unreported before its
   *  lead is reminded to ask for a check-in, and how long that reminder
   *  silences the next one for that row (ms). */
  checkInMs?: number;
  /** How much longer a watched builder's silence may run (multiplier). */
  stallBuilderSilentMultiplier?: number;
  /** How often an unchanged bad board is re-said (ms). */
  stallNudgeRepeatMs?: number;
  /** How long a held review item may stand before it is a finding (ms). */
  heldReviewItemMs?: number;
  /** How long a hold may stand unrevised before the item goes to the reader
   *  as filed (ms). Default `REVIEW_GATE_RELEASE_MS`, one hour. */
  heldReleaseMs?: number;
  /** How long a PERSON's question on a doc thread may stand with no agent
   *  reply before the lead is told (ms). Default
   *  `UNANSWERED_THREAD_DEFAULT_MS`, a day. */
  unansweredThreadMs?: number;
  /** How long a board must be without any live session — no stream, no
   *  heartbeat, no agent write — before it files past its lead (ms). */
  stallEscalateMs?: number;
  /** `StallEscalationOptions.remoteAckGraceMs`. */
  stallRemoteAckGraceMs?: number;
  /** The fleet's spawner — Team Lead — by agent id: the first addressee when
   *  a board is dead. Absent → the reader is the only one. */
  spawnerAgentId?: string;
  /** How often each board's keep-moving verdict is recorded (ms). */
  keepMovingCadenceMs?: number;
  /** Tell Home, here and on every Mac pulling this server's feeds, that
   *  what it shows may have moved (`landing-changes.ts`). */
  notifyLanding?: () => void;
  /** Boards other servers hold, as their home feeds last said, and which
   *  origin holds each: a dead one there is told to Team Lead here
   *  (`remote-escalations.ts`). Absent → this server pulls no feeds. */
  remoteBoards?: {
    views: () => readonly RemoteBoardView[];
    originOf: (boardId: string) => string | undefined;
    /** Tell the board's server that Team Lead here holds its dead stretch. */
    acknowledge?: (boardId: string, deadSince: number) => Promise<boolean>;
  };
  /** Whether a Home on another machine follows this board's feed
   *  (`home-feed-followers.ts`). */
  feedFollowed?: (workspaceId: string) => boolean;
}

/** What `createServer` keeps a handle on. The two snapshots and
 *  `stallVerdict` are deliberately NOT returned: nothing outside this module
 *  called them, and a wider surface is a wider thing to keep true. */
export interface StallWiring {
  /** The meeting doc's "is anybody listening" monitor. Stopped on shutdown. */
  leadPresence: ReturnType<typeof createLeadPresenceMonitor>;
  /** The ready-work wake. Started by `createServer`, not here. */
  readyNudger: ReadyWorkNudger;
  /** The stall wake. Started by `createServer`, not here. */
  stallNudger: StallNudger;
  /** The comment-queue bridge, for the late-bound hook `DocStore` was built
   *  with — `DocStore` is constructed before the stores this needs. */
  onLiveDocEvent: (docId: string, payload: WebhookPayload) => void;
  /** How long a person's comment on a mock or app waits to be handled
   *  (`slow-comments.ts`). It hears doc events through `onLiveDocEvent` and
   *  ticks on the stall pass; the progress route tells it of a done mark. */
  slowComments: Pick<SlowCommentWatch, 'onProgress'>;
  /** The keep-moving verdicts, for the one route that reads them. Read-only
   *  by type: recording happens on the stall tick and nowhere else. */
  keepMoving: Pick<KeepMovingRecorder, 'latest' | 'history'>;
  /** Drop every held departure. Call it AFTER the sockets come down, never
   *  before: `server.stop(true)` fires each close handler synchronously, so
   *  stopping first would arm one timer per connected agent on the way out
   *  and leave them to outlive the bus they would broadcast on. */
  stopListeningAnnouncer: () => void;
  /** A board's escalation while nobody is on it, for its home feed. */
  deadBoard: (workspaceId: string) => HomeFeedEscalation | undefined;
  /** Team Lead on another server holds this board's dead stretch. */
  holdByRemoteTeamLead: (workspaceId: string, deadSince: number) => boolean;
}

export function createStallWiring(ctx: StallWiringContext): StallWiring {
  const {
    taskStore,
    taskProjection,
    docStore,
    sse,
    dispatches,
    agentWatches,
    dataDir,
    parallelismCapView,
    capSummary,
    boardsForDoc,
    feedbackOwnerBoard,
    backTargetFor,
    reviseCallFor,
  } = ctx;
  const stallNow = ctx.stallNow ?? Date.now;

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
  /**
   * The meeting doc's "is anybody listening" — see lead-presence.ts. Reads
   * the same seat health the board's presence strip reads, scoped to the
   * board holding the doc, and pushes a change to the doc's open pages as a
   * transient (no replay: a page that reconnects asks again).
   */
  const leadPresence = createLeadPresenceMonitor({
    source: {
      boardOf: (docId) => backTargetFor(docId)?.id,
      seat: (workspaceId) => taskStore.leadSeatHealth(workspaceId),
    },
    broadcast: (docId, presence) => {
      sse.broadcastTransient(docId, presence);
    },
    onEvent: (listener) => taskStore.onEvent(listener),
    hasListeners: (docId) => sse.count(docId) > 0,
  });
  // The lead's own stream opening is what makes it deliverable, and it
  // emits no store event — so the board says so directly.
  //
  // The board's presence strip has the same problem and the same cause: a
  // session's stream closing writes nothing, so nothing would trigger the
  // roster re-read and its circle would sit there until an unrelated change
  // happened along. The transient below is what makes a departure land on an
  // open board without a reload. Transient rather than buffered: who is here
  // is a fact about now, and replaying it to a page that reconnects would
  // hand it a reading from before it left.
  // Through the announcer, not straight out: a transient on a board channel
  // wakes every agent session attached to it, and a socket moving is not by
  // itself news. A reconnect is a close and an open with no change between
  // them, and announcing both is what was costing attached peers a turn per
  // blip per board.
  //
  // And to the board's pages only. The announcer made a non-event quiet, but
  // a real arrival or departure — and every session reconnecting after a
  // deploy — still reached every attached agent's stream, and an agent can do
  // nothing with another session's circle. The streams an agent opens carry
  // its agentId and a tab's do not (agent-listening.ts), so that is the cut.
  const listeningAnnouncer = new ListeningAnnouncer((frame) =>
    sse.broadcastTransient(`ws~${frame.workspaceId}`, frame, { skipAgentStreams: true }),
  );
  sse.onAgentStreams = (channel, agentId) => {
    if (!channel.startsWith('ws~')) return;
    const workspaceId = channel.slice('ws~'.length);
    leadPresence.notify(workspaceId);
    listeningAnnouncer.observe(workspaceId, agentId, sse.agentsOn(channel).has(agentId));
  };

  const readyNudger = new ReadyWorkNudger({
    snapshot: () => taskStore.listWorkspaces().map(readyWorkSnapshot),
    lookup: (workspaceId) => {
      const ws = taskStore.getWorkspace(workspaceId);
      return ws ? readyWorkSnapshot(ws) : undefined;
    },
    // Addressed, never broadcast: a board-wide wake fanned out to every peer
    // is the cost `sendToAgent` exists to remove. `agentsOn` is the stronger
    // probe — it can tell an agent from a browser tab, which `count` cannot.
    canReach: (workspaceId, agentId) => sse.agentsOn(`ws~${workspaceId}`).has(agentId),
    send: (workspaceId, agentId, frame) =>
      sse.sendToAgent(`ws~${workspaceId}`, agentId, { ...frame }),
    idleMs: ctx.readyNudgeIdleMs ?? READY_IDLE_DEFAULT_MS,
    // Prod restarts at every merge, so without this each deploy re-fired one
    // wake per idle board over facts their leads had already been told.
    stampFile: join(dataDir, READY_NUDGE_STAMP_FILENAME),
  });

  /**
   * One board as the stall loop reads it: which rows have stopped moving, which
   * are waiting on a person nobody has actually asked, and which could not be
   * read at all.
   *
   * The classification is `evaluateStalls` → `classifyOpenTasks`, the same
   * function the keep-moving report runs. That sharing is the point rather
   * than a convenience: the report is how this project decides whether the
   * keep-moving protocol is working, and a loop that judged "stalled"
   * differently would be measured by an instrument that disagreed with it.
   *
   * Four things have to be assembled here because they need the store:
   *
   *  - **Activity per row.** The classifier takes an event list and derives
   *    each row's last movement from it. The board's own `/events` feed has
   *    measurably MISSED row edits, so what is fed in is the rows' own
   *    timestamps — `updatedAt`, `bodyWrittenAt`, `titleWrittenAt` — which are
   *    written by every path that changes a row. That is a superset of what
   *    the feed would have carried, and it needs no file read per tick.
   *  - **Open questions.** `reviewState` reports open items AND unparseable
   *    ones separately, and this is a caller that ACTS on the difference: a
   *    ticket whose questions cannot be read is exactly the ticket whose
   *    unreadable question might have explained its silence, so it goes to the
   *    gate as unreadable rather than as clear.
   *  - **Who owns the row**, from the projection's roster reader, so the
   *    answer is the one the board draws rather than a guess from a name.
   *  - **Which goals dispatch.** The decisions band is the owner's own queue
   *    by its own description; everything else in the ranked list dispatches,
   *    and a goal outside the list is formal backlog that the dispatch rule
   *    would never start.
   *
   * Comments are resolved in a SECOND pass, and only over rows the first pass
   * called stuck. A comment is the row moving — a ticket whose whole decision
   * conversation is live on its thread is not quiet — but reading every board's
   * every thread once a minute would be the one expensive thing in this loop,
   * and the rows that would benefit are precisely the handful about to be
   * reported.
   */
  const stallVerdict = (workspace: BoardWorkspace): StallVerdict => {
    const tasks = taskStore.listTasks(workspace.id);
    const ownerKindOf = taskProjection.ownerKindReader(workspace.id);
    const goals = workspace.goals;
    // Matching on the owner's NAME would be wrong — it appears in ordinary
    // goal titles. Only the decisions band is his queue.
    const ownerBand = new Set(
      goals.filter((g) => /decision/i.test(`${g.id} ${g.title}`)).map((g) => g.id),
    );
    // A band nobody has agreed to yet dispatches nothing under it — the
    // verdict the ready gate reads as `goal-triage` — so a row sitting there
    // is not judged by this loop at all: it is handed to the classifier as its
    // own set (`bands.triage`) and skipped before any bucket, and it is also
    // kept out of `dispatchable` below so a caller that never learned the
    // set still reads the row as backlog rather than as ready. The status
    // lives on the goal ROWS; the ordered goal list does not carry one.
    const triageGoals = new Set(
      taskStore
        .listGoalRows(workspace.id)
        .filter((g) => g.status === 'triage')
        .map((g) => g.id),
    );
    // A board that declares NO goals has no bands, so nothing on it is
    // backlog — `inGoalBand` in task-queue.ts states the same rule, and the
    // never-dispatch rule ranks rows against the goal list, so with no list
    // there is nothing to be outside of. Without this every row on a
    // goal-less board reads as unranked backlog and the loop goes silent over
    // exactly the boards that have no ranking to hide behind.
    const dispatchable =
      goals.length === 0
        ? new Set(tasks.map((t) => t.goal))
        : new Set(
            goals.map((g) => g.id).filter((id) => !ownerBand.has(id) && !triageGoals.has(id)),
          );

    // What each row's newest notes say. Read HERE, once per board per tick,
    // for the same reason the review items are: the gate and the classifier
    // stay pure over state this wiring gathered. The owner names come off the
    // board itself — whoever has moved a task on it as a person — so a wait
    // written in the third person ("waiting on <name>'s read") is seen
    // without this repo ever naming anybody.
    const noteClocks = buildNoteClocks(tasks, ownerNamesFrom(tasks));
    const askStampedUpdate = (t: Task): boolean => {
      const askedAt = noteClocks.get(t.id)?.askedAt;
      return askedAt !== undefined && Math.abs(t.updatedAt - askedAt) <= NOTE_STAMP_EPSILON_MS;
    };
    const rows = tasks.map((t) => ({
      id: t.id,
      title: t.title,
      status: t.status as string,
      goal: t.goal,
      after: t.after,
      createdAt: t.createdAt,
      transitions: t.transitions,
      ownerKind: ownerKindOf(t) as string,
      // `updatedAt` — unless the last thing to bump it was the board's own
      // escalation item. Filing, revising or withdrawing that item stamps
      // the row like any edit, and read as movement it would un-stall the
      // very row the item was filed about, withdraw the item, and file it
      // again a window later. The row's other clocks are untouched: a real
      // edit after ours moves `updatedAt` past this and counts as it should.
      // …and unless the last thing to bump it was the row's own ASKING note.
      // `appendNote` stamps `updatedAt` deliberately (the actor's work clock),
      // so a note reaches this clock twice: once as a note, once as a row
      // edit. Refusing the first and not the second would leave the wait
      // resetting the stall clock exactly as it did before, which is the bug.
      // Same shape as the escalation exclusion above, with a tolerance
      // because the note carries the POSTER's clock and the stamp carries the
      // store's; `EVENT_TICK_EPSILON_MS` in keep-moving.ts calls the same gap
      // one action seen twice, for the same reason.
      ...(escalationWroteAt(t).has(t.updatedAt) || askStampedUpdate(t)
        ? {}
        : { updatedAt: t.updatedAt }),
      ...(t.schedule !== undefined ? { schedule: t.schedule } : {}),
      ...(t.bodyWrittenAt !== undefined ? { bodyWrittenAt: t.bodyWrittenAt } : {}),
      ...(t.titleWrittenAt !== undefined ? { titleWrittenAt: t.titleWrittenAt } : {}),
      // A note's own clock, not just the `updatedAt` bump it causes: the
      // hook's `at` is the turn's end, which can sit minutes before the
      // server's receipt on a slow flush, and the classifier reads notes
      // directly so the CLI report and this loop agree.
      ...(t.notes !== undefined ? { notes: t.notes } : {}),
      // What the row's holder declared it is waiting on, for a thing the
      // board cannot see. Not activity and not a bucket — the gate reads it
      // to annotate the rows it names and to decide whether a lifted blockage
      // has been read (a wait declared at or after the lift says it has), and
      // the wake reads it only to stop escalating a stalled one
      // (`task-wait.ts`).
      ...(t.externalWait !== undefined ? { externalWait: t.externalWait } : {}),
    }));
    // Every row timestamp as an activity tick. Deliberately unfiltered by
    // actor: the question this feeds is "did anything touch this row", and an
    // unattributed tick beats a false silence.
    const events: Array<{ taskId: string; ts: number }> = [];
    for (const t of rows) {
      for (const ts of [t.updatedAt, t.bodyWrittenAt, t.titleWrittenAt]) {
        if (typeof ts === 'number' && ts > 0) events.push({ taskId: t.id, ts });
      }
    }
    /**
     * The asks a row is legitimately waiting on, BY ADDRESS — the
     * declaration that makes a wait a wait (rebuild step 2). Two of the
     * three places an ask can be filed are read here for every row: the
     * ticket's own items, and a payload on a comment in the ticket's body
     * doc. The third — a doc the row links — is read below for the rows the
     * first pass named, because it costs a doc walk per link.
     *
     * Openness is the Home queue's own predicate in both cases
     * (`isReviewItemOnQueue`; `pendingDeclaration` minus a gated payload),
     * so a row parks exactly while its ask is in front of the reader: a held,
     * withdrawn, answered or reader-asked-back item excuses nothing, and
     * neither does a note saying "waiting on Bryan".
     */
    const declaredAsks = (
      docId: string,
      taskId: string,
      counts: (askedBy: string | undefined) => boolean = () => true,
    ): ReviewItemRow[] => {
      const out: ReviewItemRow[] = [];
      for (const thread of docStore.peekThreads(docId)) {
        const declaring = pendingDeclaration(thread);
        if (!declaring?.review || isReviewPayloadGated(declaring.review)) continue;
        if (!counts(declaring.author?.id)) continue;
        out.push({
          taskId,
          askedAt: declaring.ts,
          address: { kind: 'thread', docId, threadId: thread.id, commentId: declaring.id },
        });
      }
      return out;
    };
    const reviewItems: ReviewItemRow[] = [];
    const unreadableReviewTaskIds = new Set<string>();
    /**
     * When each row's blockage last LIFTED (`blockage-lift.ts`). Read here,
     * on the same walk that reads the open asks, for the same reason the note
     * clocks are read here: the stores live in this wiring and the gate stays
     * pure over what it is handed.
     *
     * Both surfaces an answer can live on, like `answeredReviewItemOn`
     * below — a ticket-borne item keeps the verbatim answer and its stamp on
     * the row, a comment-borne one keeps `answeredAt` inside its payload —
     * because an answer the check cannot see is a check that stays silent
     * about exactly the row a person has already dealt with.
     */
    const lifts = new Map<string, Lift>();
    for (const t of tasks) {
      // A done row is not judged (`classifyOpenTasks` reads only `todo` and
      // `in-progress`), so nothing this loop gathers for it changes a
      // verdict, and its body's threads were most of what this pass loaded.
      if (t.status === 'done') continue;
      const state = taskStore.reviewState(t.id);
      // Absent means the row vanished between the list and this read. Treated
      // as unreadable rather than as clear, for the same reason a throw is:
      // the one thing that could exonerate the row is the thing we do not have.
      if (!state) {
        unreadableReviewTaskIds.add(t.id);
        continue;
      }
      if (state.unreadable > 0) unreadableReviewTaskIds.add(t.id);
      for (const item of taskStore.listReviewItems(t.id)) {
        if (!isReviewItemOnQueue(item)) continue;
        // The board's OWN escalation item is not the row's ask: counting it
        // would turn its anchor `blocked-on-owner` and hide from every later
        // tick the very row the item was filed about.
        if (item.createdBy === STALL_ESCALATION_ACTOR.name) continue;
        reviewItems.push({
          taskId: t.id,
          askedAt: item.createdAt,
          address: { kind: 'task', taskId: t.id, reviewItemId: item.id },
        });
      }
      reviewItems.push(...declaredAsks(taskBodyDocId(t.id), t.id));
      const answered: AnsweredAsk[] = [];
      for (const item of taskStore.listReviewItems(t.id)) {
        // The board's OWN escalation item is skipped for the reason it is
        // skipped as an open ask above: it is the board reporting that this
        // row is stuck, not an ask the row's work waits on, so an answer to
        // it would name the anchor row as newly unblocked when nothing about
        // the work changed.
        if (item.createdBy === STALL_ESCALATION_ACTOR.name) continue;
        if (item.answer !== undefined)
          answered.push({ at: item.answer.ts, headline: item.review.headline });
      }
      for (const thread of docStore.peekThreads(taskBodyDocId(t.id))) {
        for (const comment of thread.comments) {
          const review = comment.review;
          if (review?.answeredAt !== undefined)
            answered.push({ at: review.answeredAt, headline: review.headline });
        }
      }
      const lift = liftOf({
        ...(answered.length > 0 ? { answered } : {}),
        ...(t.doneWhen !== undefined ? { doneWhen: t.doneWhen } : {}),
      });
      if (lift !== undefined) lifts.set(t.id, lift);
    }

    const now = stallNow();
    // Which rows have a builder whose worktree is actually being WATCHED —
    // those the gate judges on the builder-silence clock (stall-gate.ts). A
    // dispatch whose watcher failed to arm or died is deliberately left out:
    // its activity cannot be seen, so its row keeps the ordinary clock — a
    // degraded signal must not loosen detection. The registry is fleet-wide
    // rather than per-board; task ids are opaque and unique, so a foreign
    // board's ids simply never match.
    const watchingDispatchTaskIds = new Set(
      dispatches
        .list()
        .filter((d) => d.watching)
        .map((d) => d.taskId),
    );
    // The cap and the board's own priority order, so the gate judges only
    // the rows the board may have in flight (stall-gate.ts, `parallelismCap`).
    // The order is `buildQueue`'s — the SAME computation `next_tasks` and the
    // ready-work nudge rank by — asked with `includeBlocked` so a blocked row
    // keeps its place in the order rather than vanishing and promoting the
    // row behind it; the gate itself decides which rows spend a slot.
    const parallelismCap = taskStore.parallelismCap(workspace.id)?.value ?? DEFAULT_PARALLELISM_CAP;
    const priorityOrder = buildQueue(tasks, goals, {
      includeBlocked: true,
      goalRows: taskStore.listGoalRows(workspace.id),
    }).map((row) => row.id);
    const input = {
      tasks: rows,
      events,
      reviewItems,
      ...(noteClocks.size > 0 ? { noteClocks } : {}),
      ...(lifts.size > 0 ? { lifts } : {}),
      bands: { dispatchable, ownerBand, triage: triageGoals },
      unreadableReviewTaskIds,
      now,
      parallelismCap,
      priorityOrder,
      ...(ctx.stallNudgeQuietMs !== undefined ? { quietMs: ctx.stallNudgeQuietMs } : {}),
      ...(ctx.checkInMs !== undefined ? { checkInMs: ctx.checkInMs } : {}),
      ...(watchingDispatchTaskIds.size > 0 ? { watchingDispatchTaskIds } : {}),
      ...(ctx.stallBuilderSilentMultiplier !== undefined
        ? { builderSilentMultiplier: ctx.stallBuilderSilentMultiplier }
        : {}),
    };
    const first = evaluateStalls(input);
    // The check-in candidates ride with the stalled and unfiled rows, and
    // they have to. `stall-gate.ts` says of the check-in that
    // `sinceActivityMs` "already folds in worktree churn, comments and board
    // events" — that sentence is only true of a row this second pass looked
    // at, because the fold IS this loop. Left out, a builder churning its
    // worktree for the whole half hour still owes a check-in on the first
    // pass's board-only clock, which is the false wake the worktree witness
    // was added to stop, arriving through a second door.
    // …and the unresumed rows ride with them for the same reason: a row whose
    // only recent movement is a comment on its thread would otherwise read as
    // untouched since the lift, which is precisely the claim this finding
    // makes. Almost all of them are already here as stalled rows; the ones
    // that are not — a row the parallelism cap holds back, a row whose
    // declared wait was declared BEFORE its lift or has lapsed — are exactly
    // the ones with no other reason to be looked at, so leaving them out
    // would aim the gap at them. A row whose wait was declared at or after
    // the lift and still stands is on neither list: the gate reads that
    // declaration as the answer having been read (`stall-gate.ts`), so it
    // leaves this set on the first pass and its linked docs are not walked.
    //
    // The person-owned RECORD rides along too. It wakes nobody, but the
    // second pass is where a comment-borne ask on a doc the row LINKS is
    // found — and finding one moves the row off this record and onto
    // `waiting`, with the item's address. Leaving it out would not make the
    // tick cheaper (it was in this set as an `unfiled` row until 2026-09-22)
    // and would make the record claim nothing is filed when something is.
    //
    // DEDUPED, which the other three lists never needed: they are disjoint by
    // construction (`evaluateStalls`'s else-if chain) and this one is not, so
    // without it a row that is both stalled and unresumed would have its
    // linked docs walked twice and push every ask on them twice — the same
    // item arriving as two addresses on the `waiting` line.
    const suspect = [
      ...new Map(
        [
          ...first.stalled,
          ...first.unfiled,
          ...first.awaitingPerson,
          ...first.checkIn,
          ...first.unresumed,
        ].map((row) => [row.id, row] as const),
      ).values(),
    ];
    if (suspect.length === 0) return first;
    // Second pass over the handful the first pass named. A doc that was never
    // opened holds no threads and answers nothing, which is the right answer:
    // a row with no discussion has no comment activity to find.
    //
    // The same walk also collects the asks the first pass could not: a
    // review item filed as a payload ON A COMMENT of a doc the row LINKS —
    // on the reader's Home queue exactly like a ticket-borne one, so a row
    // behind one is legitimately waiting, and the loop woke a live lead over
    // exactly this shape. Read by `declaredAsks`, the same predicate the
    // ticket's own doc was read with above.
    const threadActivity = new Map<string, number>();
    const commentAsks: ReviewItemRow[] = [];
    // How many rows link each doc — the fact that decides whether an ask on a
    // doc is unambiguously about ONE row. Counted over every row on the board,
    // not just the suspects: a doc shared with a row that is moving fine is
    // still a shared doc. Done and archived rows count too, deliberately, and
    // that is the safe direction — a higher count parks fewer rows, which
    // leaves the watchdog noisier rather than switched off.
    const linkingRowCount = new Map<string, number>();
    for (const t of tasks) {
      const seen = new Set<string>();
      for (const ref of t.links ?? []) {
        if (ref.kind !== 'doc' && ref.kind !== 'thread') continue;
        if (seen.has(ref.docId)) continue;
        seen.add(ref.docId);
        linkingRowCount.set(ref.docId, (linkingRowCount.get(ref.docId) ?? 0) + 1);
      }
    }
    /** The newest comment time on a doc's discussion — somebody talking on
     *  it is the row moving. The asks on it are `declaredAsks`'s to read. */
    const newestComment = (docId: string): number => {
      let newest = 0;
      for (const thread of docStore.peekThreads(docId)) {
        if (thread.lastActivity > newest) newest = thread.lastActivity;
      }
      return newest;
    };
    for (const row of suspect) {
      let newest = newestComment(taskBodyDocId(row.id));
      // A registered builder's worktree churn is the row moving, exactly as
      // a comment is — the builder works in a checkout the board cannot see,
      // and without this the loop woke leads over its silence (8 of 9 wakes
      // one night). Merged as max into the same exoneration seam; a closed,
      // dead, or silent dispatch contributes nothing here, and which clock
      // then stands is `watchingDispatchTaskIds` above: the builder-silence
      // one for a dispatch still watching, the ordinary one otherwise.
      const dispatchTs = dispatches.activityFor(row.id);
      if (dispatchTs !== undefined && dispatchTs > newest) newest = dispatchTs;
      // Somebody rewriting the doc the row is ABOUT is the row moving, for
      // the same reason a comment and a builder's worktree churn are: the
      // work is happening somewhere the board's own timestamps cannot see.
      // Measured on the live board — a row whose agent edited its linked doc
      // continuously woke the lead three times in one hour.
      //
      // Merged into `threadActivity` rather than passed as a fifth argument,
      // because that map is already this loop's ONE exoneration seam:
      // stall-gate.ts says so where it defines `watchingDispatchTaskIds`
      // ("worktree activity itself arrives merged into `threadActivity` by
      // the caller; this set only says whose silence is a builder's"). A
      // third parallel notion of activity would have to be taught to
      // `evaluateStalls`, the CLI report, and every future caller.
      //
      // Scope is the row's OWN links — a doc it cites and any doc it holds a
      // thread ref into. Deliberately not the row's `task:<id>` body doc:
      // that doc is written by the projection on any row change, so
      // counting it would exonerate a row for changing its own status.
      //
      // KNOWN LIMIT, and the reason a row can still wake falsely while
      // somebody edits its doc: linking the doc is the OPT-IN GESTURE. A row
      // with empty `links` gets nothing from this — the row that filed this
      // very fix had none, so its own false wake was the worktree shape
      // (`watchingDispatchTaskIds` above), not this one. There is no
      // automatic association to fall back on: the only candidate is matching
      // the editing agent against the row's assignee, and that over-exonerates
      // the moment one agent holds two rows, which is the direction that
      // turns the watchdog off rather than merely making it noisy. Removing
      // the link requirement is a ranked decision, not a cleanup.
      const task = taskStore.getTask(row.id);
      const ownerId = task === undefined ? undefined : taskStore.ownerIdOf(task);
      for (const ref of task?.links ?? []) {
        if (ref.kind !== 'doc' && ref.kind !== 'thread') continue;
        const editedAt = docStore.lastContentChangeFor(ref.docId);
        if (editedAt !== undefined && editedAt > newest) newest = editedAt;
        // …and that doc's DISCUSSION, on the same opt-in gesture and by the
        // same rules as the row's own doc. The prose fold above could never
        // have covered it: `schema.ts` writes threads with no transaction
        // origin, and `lastContentChangeFor` refuses an unnamed origin on
        // purpose (see doc-activity-stall.test.ts's origins pair), so a
        // question asked where the work actually is — on a mock, a design
        // doc, a diff — left the row reading as quiet with nobody waiting.
        // Measured 2026-09-04: five wakes in sixty-five minutes over two
        // rows, one of them a mock round sitting on the reader's queue.
        //
        // The ask half is SCOPED, because a doc is a shared surface: a design
        // doc linked by four rows must not park all four, indefinitely, on one
        // unanswered question that only one of them is actually waiting on.
        // The row's own `task:<id>` doc needs no such scoping — a task-body
        // thread belongs to exactly one row by construction.
        //
        // Two ways an ask can be about THIS row, and the first is why the
        // owner test is not enough on its own:
        //
        //  - Nothing else links the doc. Then the ask cannot be about another
        //    row, whoever typed it, so a builder's question on a lead-owned
        //    row parks it. Scoping on the owner alone missed exactly this and
        //    left the row waking while a person owed it an answer.
        //  - Otherwise the asker must be the row's owner, which is the only
        //    signal that separates the four-row design doc's rows from each
        //    other. Matching the row's ASSIGNEE instead was considered and
        //    rejected — see the known limit above; it over-exonerates the
        //    moment one agent holds two rows.
        //
        // An ask by a person, or by an agent the roster cannot place, counts
        // for nobody on a shared doc; it is still MOVEMENT on the doc, which
        // is the `newest` half below and stays unscoped, because that
        // exoneration expires with the quiet window rather than lasting as
        // long as the question does.
        const discussed = newestComment(ref.docId);
        if (discussed > newest) newest = discussed;
        commentAsks.push(
          ...declaredAsks(ref.docId, row.id, (askedBy) => {
            if ((linkingRowCount.get(ref.docId) ?? 0) <= 1) return true;
            if (ownerId === undefined || askedBy === undefined) return false;
            return (taskStore.resolveAgentId(askedBy) ?? askedBy) === ownerId;
          }),
        );
      }
      if (newest > 0) threadActivity.set(row.id, newest);
    }
    if (threadActivity.size === 0 && commentAsks.length === 0) return first;
    return evaluateStalls({
      ...input,
      reviewItems: [...input.reviewItems, ...commentAsks],
      ...(threadActivity.size > 0 ? { threadActivity } : {}),
    });
  };
  const heldReviewItemMs = ctx.heldReviewItemMs ?? HELD_ITEM_DEFAULT_MS;
  const heldReleaseMs = ctx.heldReleaseMs ?? REVIEW_GATE_RELEASE_MS;
  /**
   * Every COMMENT-borne review item the gate is holding on a board, in the
   * shape the stall monitor reads.
   *
   * The ticket-borne twin (`taskStore.heldReviewItems`) reads one array off
   * each row; there is no such array here — a comment-borne item lives in its
   * doc's CRDT — so this walks the same three doc families the queue itself
   * walks: task bodies, goal bodies, and the workspace's own docs. Bounded by
   * the board's size and run on the stall tick, the same cadence
   * `stallVerdict` already pays for.
   *
   * Without it a hold on this surface would be silent to the lead: the filer
   * gets its wake at filing time and nothing would ever complain again, which
   * is the "held for hours, nobody told" shape the five-minute window exists
   * to prevent.
   */
  /**
   * Every doc on this board with an open thread whose last speaker is a
   * PERSON — a question nobody has answered — past the day window.
   *
   * The counterpart to `heldThreadReviewItems` above, and bounded more
   * tightly on purpose: `workspace.docIds` only, not task and goal bodies.
   * A ticket body's unanswered comment sits on a row the lead is already
   * driving and that every other finding here can speak about; a doc's sits
   * on a surface that may hang on no task at all, which is the case the
   * board could not see. Widening it later is one loop; starting wide would
   * have made the first deploy's volume unreadable.
   *
   * Archived docs are skipped — a retired surface's open thread is not work
   * anybody owes an answer on.
   */
  function unansweredDocThreads(workspace: BoardWorkspace): UnansweredThreadInput[] {
    const out: UnansweredThreadInput[] = [];
    for (const docId of workspace.docIds) {
      // No archived check: archiving MOVES a doc's files out of the data dir
      // (`doc-store-workspaces.ts`), so a retired surface is not on this list
      // to begin with.
      const meta = docStore.peekMeta(docId);
      const title = meta?.title || meta?.relPath?.split('/').pop() || docId;
      for (const thread of docStore.peekThreads(docId, { status: 'open' })) {
        const ask = personAwaitingReply(thread);
        if (ask === undefined) continue;
        out.push({ ...ask, id: docId, docId, title, threadId: thread.id });
      }
    }
    return out;
  }
  function heldThreadReviewItems(workspace: BoardWorkspace): HeldItemInput[] {
    const out: HeldItemInput[] = [];
    const scan = (docId: string, title: string, taskId?: string) => {
      for (const thread of docStore.peekThreads(docId, { status: 'open' })) {
        for (const comment of thread.comments) {
          const review = comment.review;
          // `held`, not `gated`: a verdict still out is seconds old, and a
          // complaint about it would fire on every fresh filing.
          // A refusal is not a hold to chase or release — see `heldReviewItems`.
          if (!review || !isReviewPayloadHeld(review) || review.judge === undefined) continue;
          if (review.judge.refused !== undefined) continue;
          out.push({
            title,
            ...(taskId !== undefined ? { taskId } : {}),
            docId,
            threadId: thread.id,
            commentId: comment.id,
            // The comment IS the item on this surface — see `HeldItemRow`.
            reviewItemId: comment.id,
            headline: review.headline,
            reason: review.judge.reason,
            heldAt: review.judge.at,
            filedBy: comment.author.name,
            ...(comment.author.id ? { filerAgentId: comment.author.id } : {}),
            revise: reviseCallFor({
              kind: 'thread',
              docId,
              threadId: thread.id,
              commentId: comment.id,
            }),
          });
        }
      }
    };
    for (const task of taskStore.listTasks(workspace.id)) {
      if (task.status === 'done') continue;
      scan(taskBodyDocId(task.id), task.title, task.id);
    }
    for (const goal of taskStore.listGoalRows(workspace.id)) {
      if (goal.status === 'done') continue;
      scan(taskBodyDocId(goal.id), goal.title);
    }
    for (const docId of workspace.docIds) {
      const meta = docStore.peekMeta(docId);
      scan(docId, meta?.title || meta?.relPath?.split('/').pop() || docId);
    }
    return out;
  }
  /**
   * Has anybody ANSWERED a review item on this row, on either surface? The
   * ticket-borne items live on the row; the comment-borne ones live in the
   * row's body doc, the same two places `heldThreadReviewItems` walks and for
   * the same reason — an answer the gate cannot see is a gate that fires at
   * the reader who did the work.
   */
  function answeredReviewItemOn(taskId: string): boolean {
    for (const item of taskStore.listReviewItems(taskId)) {
      // `answer` is the whole close on this surface — the ticket-borne item
      // carries the verbatim words and their timestamp there, and
      // `isReviewItemOpen` reads exactly this field. The comment-borne twin
      // below carries its stamp inside the payload instead, which is what
      // `reviewAnswered` reads; two spellings of one question, because the
      // two surfaces store an answer in two places.
      if (item.answer !== undefined) return true;
    }
    for (const thread of docStore.peekThreads(taskBodyDocId(taskId))) {
      for (const comment of thread.comments) {
        if (comment.review !== undefined && reviewAnswered(comment.review)) return true;
      }
    }
    return false;
  }
  /**
   * What has this row's builder changed? The dispatch registry is the only
   * thing on the board that knows where a builder works, so a row nobody
   * registered a dispatch for answers `undefined` — no evidence, and the UI
   * gate then says nothing about it rather than guessing from its prose.
   *
   * Each dispatch is read from its own BASELINE — the commit its worktree
   * sat on when it was registered — so a worktree reused for a second task
   * does not hand the first task's files to the second. The registry records
   * that at registration; a dispatch with none falls back to the default
   * branch's merge base.
   *
   * Memoised per worktree-and-baseline for the life of ONE BOARD's pass,
   * because the read spawns git. The map is thrown away with that pass, so
   * the next tick sees whatever the builder has written since — and a
   * worktree serving rows on two boards is read once per board, which is the
   * price of each board's snapshot being its own.
   *
   * `prepared` is the timer's path: every worktree already read, without
   * holding the loop, by `readChangedWork` in the tick's `prepare`. The
   * synchronous read below spawns about a dozen git processes per worktree
   * and WAITS on each — 1.9s of loop for four dispatches, in a reproduction
   * where the process itself spent 40ms of CPU — so on that path a worktree
   * missing from the map (a dispatch registered since `prepare` ran) answers
   * no evidence for one tick rather than paying for it inline.
   */
  function changedFilesReader(
    prepared?: ReadonlyMap<string, ChangedWork | undefined>,
  ): (taskId: string) => ChangedWork | undefined {
    const worktreeOf = soleDispatchWorktrees();
    const byWorktree = new Map<string, ChangedWork | undefined>();
    return (taskId) => {
      const dispatch = worktreeOf.get(taskId);
      if (dispatch === undefined) return undefined;
      const { path: worktreePath, since } = dispatch;
      const path = changedWorkKey(worktreePath, since);
      if (prepared !== undefined) return prepared.get(path);
      if (!byWorktree.has(path)) {
        // A worktree that has vanished, is not a repo, or whose git fails
        // reads as no evidence — never as "changed nothing". Throwing here
        // would take the whole stall pass down over one builder's checkout.
        let work: ChangedWork | undefined;
        try {
          work = changedFilesInWorktree(worktreePath, since) ?? undefined;
        } catch {
          work = undefined;
        }
        byWorktree.set(path, work);
      }
      return byWorktree.get(path);
    };
  }
  /** Two dispatches on one worktree with different starting lines are two
   *  different questions, so the baseline is part of the key. */
  const changedWorkKey = (worktreePath: string, since: string | undefined): string =>
    `${worktreePath}\u0000${since ?? ''}`;
  /** Each open dispatch's checkout and baseline, by task, for the dispatches
   *  that hold their checkout alone. */
  function soleDispatchWorktrees(): Map<string, { path: string; since: string | undefined }> {
    const open = dispatches.list();
    // Two live dispatches in one checkout are one pile of edits with no way
    // to say whose, and a stylesheet written for either would convict both.
    // Ambiguous evidence is no evidence: both rows go unjudged.
    const sharers = new Map<string, number>();
    for (const d of open) sharers.set(d.worktreePath, (sharers.get(d.worktreePath) ?? 0) + 1);
    return new Map(
      open
        .filter((d) => sharers.get(d.worktreePath) === 1)
        .map((d) => [d.taskId, { path: d.worktreePath, since: d.baseCommit }]),
    );
  }
  /**
   * Every sole dispatch's changed files, read with each git process awaited,
   * one worktree after another. The tick's `prepare` runs this; the tick then
   * reads the map it leaves in `preparedChangedWork` and spawns nothing.
   */
  async function readChangedWork(): Promise<Map<string, ChangedWork | undefined>> {
    const out = new Map<string, ChangedWork | undefined>();
    for (const { path, since } of soleDispatchWorktrees().values()) {
      const key = changedWorkKey(path, since);
      if (out.has(key)) continue;
      let work: ChangedWork | undefined;
      try {
        work = (await changedFilesInWorktreeAsync(path, since)) ?? undefined;
      } catch {
        work = undefined;
      }
      out.set(key, work);
    }
    return out;
  }
  /** What the last `prepare` read, until the snapshot that follows it takes it.
   *  Unset outside the timer's path, so `nudgeStalls` reads git itself. */
  let preparedChangedWork: Map<string, ChangedWork | undefined> | undefined;
  /** The timed pass's read-ahead, held from `prepare` to `snapshot`. */
  let preparedThreads: ThreadsAhead | undefined;
  const stallSnapshot = (
    workspace: BoardWorkspace,
    prepared?: ReadonlyMap<string, ChangedWork | undefined>,
  ): StallSnapshot => {
    const verdict = stallVerdict(workspace);
    const capRead = taskStore.parallelismCap(workspace.id);
    // Review items the quality gate is holding past the window — a fourth
    // finding beside the three the gate computes. Read off the store rather
    // than through the classifier, because a held item is not a row's state:
    // it is an ask that exists on a ticket and on nobody's queue, and the
    // remedy (get the filer to revise) is the filer's, not the row's owner's.
    //
    // BOTH surfaces, one list. A hold the lead never hears about is the same
    // silence whichever verb filed it.
    //
    // A hold that has stood unrevised past the release window is not a
    // finding at all: it goes to the reader as filed, on this tick, and
    // drops out of the list. This loop is where it happens because it is
    // already the one walk over every hold on both surfaces, once a minute.
    const now = stallNow();
    const held = overdueHeldItems(
      [
        // The ticket-borne holds, each carrying the call that ends it —
        // spelled by `reviseCallFor`, the same function the filer's wake and
        // the tool result use, so the lead's report cannot name a different
        // verb from the one the filer was told to call. A ticket's OWN
        // decision is reported under the derived id and addressed at the
        // ticket alone, because that row has no item id.
        ...taskStore.heldReviewItems(workspace.id).map((item) => ({
          ...item,
          revise: reviseCallFor(
            item.reviewItemId === LEGACY_REVIEW_ITEM_ID
              ? { kind: 'decision', taskId: item.taskId }
              : { kind: 'task', taskId: item.taskId, reviewItemId: item.reviewItemId },
          ),
        })),
        ...heldThreadReviewItems(workspace),
      ].filter((item) => !(now - item.heldAt > heldReleaseMs && ctx.releaseUnrevisedHold(item))),
      now,
      heldReviewItemMs,
    );
    // Items a person asked a question on and the filer has not revised: off
    // the reader's queue, so they excuse their ticket nothing and it reads as
    // plain quiet. Named in the wake so the lead is told what the silence is
    // and which call ends it — a reply on the thread does not.
    const askedBack: Array<Omit<AskedBackRow, 'askedMs'>> = [];
    for (const task of taskStore.listTasks(workspace.id)) {
      if (task.status === 'done') continue;
      for (const item of taskStore.listReviewItems(task.id)) {
        const question = pendingQuestionOf(item);
        if (!question || item.createdBy === STALL_ESCALATION_ACTOR.name) continue;
        askedBack.push({
          id: task.id,
          title: task.title,
          reviewItemId: item.id,
          headline: item.review.headline,
          askedBy: question.by,
          askedAt: question.ts,
          revise: reviseCallFor(
            item.id === LEGACY_REVIEW_ITEM_ID
              ? { kind: 'decision', taskId: task.id }
              : { kind: 'task', taskId: task.id, reviewItemId: item.id },
          ),
        });
      }
    }
    const askedBackRows = overdueAskedBack(
      askedBack,
      stallNow(),
      ctx.stallNudgeQuietMs ?? STALL_QUIET_DEFAULT_MS,
    );
    // A person's question on a doc that no agent has answered. Its own
    // window — a day, not the board's quiet window — because the clock it
    // runs on is a person's patience rather than an agent's silence.
    const unanswered = overdueUnansweredThreads(
      unansweredDocThreads(workspace),
      now,
      ctx.unansweredThreadMs ?? UNANSWERED_THREAD_DEFAULT_MS,
    );
    // The board's PULSE: when a session last reported here. Notes are written
    // by sessions and by nothing else — the Stop hook posts one per turn — so
    // the newest note across the board is the cheapest honest answer to "is
    // anybody working this board", and an agent transition covers a session
    // that moves rows without narrating. A person's edit is deliberately NOT
    // counted: the escalation is addressed TO the person, and letting their
    // own writing suppress it would make the item disappear exactly when they
    // touched the board. Read only by the escalation (`stall-escalation.ts`).
    let agentActiveAt = 0;
    for (const task of taskStore.listTasks(workspace.id)) {
      for (const note of task.notes ?? []) if (note.ts > agentActiveAt) agentActiveAt = note.ts;
      for (const tr of task.transitions ?? [])
        if (tr.by?.kind === 'agent' && tr.ts > agentActiveAt) agentActiveAt = tr.ts;
    }
    // …and the board's SESSIONS, from the store's own attachment records: a
    // session can be present and deliverable having written nothing on any
    // row yet. Both reads are what `hasLiveAttachment` and the presence strip
    // already answer from; nothing here is measured a second way.
    // The UI gate's breaches (`ui-review-gate.ts`): rows an agent filed whose
    // builder has touched a screen with nobody's answer on the row. The
    // verdict is the changed-file list, not the row's prose — a word list run
    // over the body was wrong six times out of six.
    const ungatedUi = collectUngatedUiRows(taskStore.listTasks(workspace.id), {
      isAgentName: (name) => taskStore.resolveAgentId(name) !== null,
      changedWork: changedFilesReader(prepared),
      answeredReviewItem: answeredReviewItemOn,
    });
    const sessionLive = taskStore.hasLiveAttachment(workspace.id);
    let sessionObservedAt = 0;
    for (const att of taskStore.listAttachments(workspace.id)) {
      const seen = Math.max(att.lastHeartbeat ?? 0, att.lastToolCallAt ?? 0);
      if (seen > sessionObservedAt) sessionObservedAt = seen;
    }
    return {
      workspaceId: workspace.id,
      ...(workspace.leadAgentId !== undefined ? { leadAgentId: workspace.leadAgentId } : {}),
      ...(agentActiveAt > 0 ? { agentActiveAt } : {}),
      sessionLive,
      ...(sessionObservedAt > 0 ? { sessionObservedAt } : {}),
      retired: workspace.retiredAt !== undefined,
      stalled: verdict.stalled,
      unfiled: verdict.unfiled,
      ...(verdict.awaitingPerson.length > 0 ? { awaitingPerson: verdict.awaitingPerson } : {}),
      ...(verdict.unresumed.length > 0 ? { unresumed: verdict.unresumed } : {}),
      ...(verdict.waiting.length > 0 ? { waiting: verdict.waiting } : {}),
      ...(verdict.declaredWaits.length > 0 ? { declaredWaits: verdict.declaredWaits } : {}),
      considered: verdict.considered,
      undetermined: verdict.undetermined,
      ...(verdict.beyondCapacity > 0 ? { beyondCapacity: verdict.beyondCapacity } : {}),
      ...(capRead ? { parallelismCap: capSummary(capRead) } : {}),
      ...(held.length > 0 ? { held } : {}),
      ...(askedBackRows.length > 0 ? { askedBack: askedBackRows } : {}),
      ...(unanswered.length > 0 ? { unanswered } : {}),
      ...(ungatedUi.length > 0 ? { ungatedUi } : {}),
      ...(verdict.checkIn.length > 0 ? { checkIn: verdict.checkIn } : {}),
    };
  };
  /**
   * The addressees past the lead: when a board has had NO live session for
   * the escalation window, its stall frame goes to Team Lead on whichever
   * board it is attached to, and only if Team Lead is unreachable too does
   * the board file a review item on the reader's own queue
   * (`stall-escalation.ts`). Driven by the nudger's tick because it reads the
   * same snapshot the wake does, on the same clock.
   */
  /** How Team Lead is reached, built once: both escalations address the same
   *  session on the same board, or neither does. */
  const teamLeadReach: TeamLeadReach | undefined =
    ctx.spawnerAgentId === undefined
      ? undefined
      : {
          agentId: ctx.spawnerAgentId,
          boards: () => taskStore.listWorkspaces().map((w) => w.id),
          // The same addressed delivery the wake rides — `agentsOn` rather
          // than `count`, for the reason the nudger below gives.
          canReach: (workspaceId, agentId) => sse.agentsOn(`ws~${workspaceId}`).has(agentId),
          send: (workspaceId, agentId, frame) =>
            sse.sendToAgent(`ws~${workspaceId}`, agentId, { ...frame }),
        };
  const remoteEscalations =
    teamLeadReach !== undefined && ctx.remoteBoards !== undefined
      ? new RemoteEscalations({
          teamLead: {
            ...teamLeadReach,
            send: (workspaceId, agentId, frame) =>
              sse.sendToAgent(`ws~${workspaceId}`, agentId, { ...frame }),
          },
          originOf: ctx.remoteBoards.originOf,
          ...(ctx.remoteBoards.acknowledge ? { acknowledge: ctx.remoteBoards.acknowledge } : {}),
        })
      : undefined;
  const escalations = new StallEscalations({
    store: taskStore,
    dataDir,
    ...(ctx.stallEscalateMs !== undefined ? { escalateMs: ctx.stallEscalateMs } : {}),
    ...(ctx.stallRemoteAckGraceMs !== undefined
      ? { remoteAckGraceMs: ctx.stallRemoteAckGraceMs }
      : {}),
    ...(teamLeadReach !== undefined ? { teamLead: teamLeadReach } : {}),
    // The board's home feed moved: a Home elsewhere re-reads it.
    ...(ctx.notifyLanding ? { onDeadBoardChange: () => ctx.notifyLanding?.() } : {}),
    ...(ctx.feedFollowed ? { feedFollowed: ctx.feedFollowed } : {}),
  });
  /**
   * The measurement (`keep-moving-verdict.ts`), fed the SAME snapshots the
   * wake reads, on the same tick: it cannot judge a different board than the
   * lead is told about, and it stops only when the server does.
   */
  const keepMoving = new KeepMovingRecorder({
    path: join(dataDir, KEEP_MOVING_VERDICTS_FILENAME),
    ...(ctx.keepMovingCadenceMs !== undefined ? { cadenceMs: ctx.keepMovingCadenceMs } : {}),
    // A hold counts once it has stood as long as a row may stay quiet.
    ...(ctx.stallNudgeQuietMs !== undefined ? { heldOverMs: ctx.stallNudgeQuietMs } : {}),
    // The board's own filings to the reader: written as the server, so the
    // author name is the only mark they carry.
    escalatedSince: (workspaceId, since) => {
      let n = 0;
      for (const task of taskStore.listTasks(workspaceId)) {
        for (const item of task.reviews ?? []) {
          if (item.createdAt >= since && item.createdBy === STALL_ESCALATION_ACTOR.name) n += 1;
        }
      }
      return n;
    },
  });
  // Rides the stall pass's clock and the same addressed delivery: a board
  // whose agents keep taking over two minutes on a person's mock comment
  // wakes its lead once an hour at most.
  const slowComments = new SlowCommentWatch({
    now: stallNow,
    boardsForDoc,
    leadOf: (workspaceId) => taskStore.getWorkspace(workspaceId)?.leadAgentId,
    canReach: (workspaceId, agentId) => sse.agentsOn(`ws~${workspaceId}`).has(agentId),
    send: (workspaceId, agentId, frame) =>
      sse.sendToAgent(`ws~${workspaceId}`, agentId, { ...frame }),
    log: (line) => console.error(line),
  });
  // A line written as needing a person, with everything else met and the
  // builder yet to say it is ready (`review-items/done-when-ready.ts`). On the
  // stall tick because it is the same question — why is this task not
  // closing — and the reminder goes to the task's agent, never to the person.
  const doneWhenReady = new DoneWhenReadyNudger({
    workspaces: () => taskStore.listWorkspaces(),
    tasks: (workspaceId) => taskStore.listTasks(workspaceId),
    ownerIdOf: (task) => taskStore.ownerIdOf(task),
    canReach: (workspaceId, agentId) => sse.agentsOn(`ws~${workspaceId}`).has(agentId),
    send: (workspaceId, agentId, frame) =>
      sse.sendToAgent(`ws~${workspaceId}`, agentId, { ...frame }),
    taskUrl: (workspaceId, taskId) =>
      `${ctx.externalBaseUrl?.() ?? ''}${taskDeepLink(workspaceId, taskId)}`,
    // Ticked inside `snapshot`, while the threads read ahead are still held.
    lastCommentAt: (task) => {
      let newest = 0;
      for (const thread of docStore.peekThreads(taskBodyDocId(task.id))) {
        if (thread.lastActivity > newest) newest = thread.lastActivity;
      }
      return newest;
    },
    toldPath: join(dataDir, DONE_WHEN_READY_TOLD_FILENAME),
  });
  /**
   * The aging half of the unfiled-wait check: a task whose agent said it is
   * waiting on a person, that its lead was told about a window ago and nobody
   * has filed, goes to Team Lead and then — only if Team Lead cannot be
   * reached — onto the owner's queue, as ONE item for the whole server
   * (`waiting-unfiled-escalation.ts`). Same Team Lead reach the dead-board
   * escalation uses, built once so the two cannot address different sessions.
   */
  const waitingUnfiled = new WaitingUnfiledEscalations({
    store: taskStore,
    dataDir,
    ...(ctx.stallNudgeQuietMs !== undefined ? { agingMs: ctx.stallNudgeQuietMs } : {}),
    ...(teamLeadReach !== undefined ? { teamLead: teamLeadReach } : {}),
  });
  /**
   * The docs the snapshot below reads threads from, each with the filter it
   * reads them under: every unfinished row's body (`stallVerdict` reads all
   * threads), every unfinished goal body and every board doc (open threads
   * only). A doc two walks read is read for the wider one. A done row's body
   * is read by neither walk. Links are left to the snapshot — it reads them
   * only for the handful of rows it already called stuck.
   */
  const stallReadTargets = (): Map<string, 'open' | undefined> => {
    const targets = new Map<string, 'open' | undefined>();
    const add = (docId: string, status: 'open' | undefined) => {
      if (!targets.has(docId) || status === undefined) targets.set(docId, status);
    };
    for (const workspace of taskStore.listWorkspaces()) {
      for (const task of taskStore.listTasks(workspace.id)) {
        if (task.status !== 'done') add(taskBodyDocId(task.id), undefined);
      }
      for (const goal of taskStore.listGoalRows(workspace.id)) {
        if (goal.status !== 'done') add(taskBodyDocId(goal.id), 'open');
      }
      for (const docId of workspace.docIds) add(docId, 'open');
    }
    return targets;
  };
  const stallNudger = new StallNudger({
    now: stallNow,
    // On the timer, the cold docs the snapshot reads are read first, a slice
    // at a time, and NOT loaded: their threads are held for the snapshot and
    // the docs stay out of memory (`DocStore.peekThreads`, the only thread
    // read in this module, and the one `reviewState` reads through). The snapshot itself is one
    // synchronous pass over every board, and at 3,000 rows it spent about
    // half a second loading the docs an idle sweep had released; loading
    // them here instead kept them resident, since this runs every ten
    // minutes and the shortest residency window is thirty.
    //
    // The builders' worktrees are read here too, and for a bigger reason:
    // the UI gate's git reads, done inside the snapshot, held the loop for
    // ~460ms per open dispatch in a local reproduction, on every tick.
    prepare: async () => {
      preparedChangedWork = await readChangedWork();
      // A pass that prepared and never ticked leaves its read-ahead here.
      preparedThreads?.drop();
      preparedThreads = await docStore.readThreadsAhead(stallReadTargets());
    },
    snapshot: () => {
      const prepared = preparedChangedWork;
      preparedChangedWork = undefined;
      const threadsAhead = preparedThreads;
      preparedThreads = undefined;
      let snapshots: StallSnapshot[];
      try {
        snapshots = taskStore.listWorkspaces().map((ws) => stallSnapshot(ws, prepared));
      } finally {
        threadsAhead?.drop();
      }
      keepMoving.observe(snapshots, stallNow());
      doneWhenReady.tick(stallNow());
      slowComments.tick();
      return snapshots;
    },
    // Addressed, never broadcast, and `agentsOn` rather than `count` for the
    // same reason the ready-work wake uses it: `count` cannot tell an agent
    // from an open browser tab, and a wake fanned out to every peer is the
    // cost addressed delivery exists to remove.
    canReach: (workspaceId, agentId) => sse.agentsOn(`ws~${workspaceId}`).has(agentId),
    // The fallback addressees, read off the SAME set `canReach` answers from
    // — so the monitor cannot enumerate a session it would then decline to
    // send to. A board whose lead has stopped listening still reaches whoever
    // is actually on it.
    attachedAgents: (workspaceId) => [...sse.agentsOn(`ws~${workspaceId}`)],
    send: (workspaceId, agentId, frame) =>
      sse.sendToAgent(`ws~${workspaceId}`, agentId, { ...frame }),
    // The held item's FILER, addressed the same way. The lead learns of it in
    // the stall frame; the filer is the one who can end it in a call.
    sendToFiler: (workspaceId, agentId, frame) =>
      sse.sendToAgent(`ws~${workspaceId}`, agentId, { ...frame }),
    // The lead hears of a hold at the quiet window — the window the verdict
    // above counts it under — not at the filer's shorter one.
    ...(ctx.stallNudgeQuietMs !== undefined ? { leadHeldMs: ctx.stallNudgeQuietMs } : {}),
    // A frame whose every named task moved inside two quiet windows waits
    // (`everyNamedTaskMoved`) — an hour at the default half hour, and the
    // same ratio on a server run with a shorter window.
    ...(ctx.stallNudgeQuietMs !== undefined ? { movedWithinMs: 2 * ctx.stallNudgeQuietMs } : {}),
    ...(ctx.stallNudgeRepeatMs !== undefined ? { repeatMs: ctx.stallNudgeRepeatMs } : {}),
    // One task costs the lead a check-in reminder at most once per window —
    // the same window that makes the row due, so the reminder is one per
    // missed check-in. This survived the sent sets added on 2026-09-17 only
    // because the check-in's token names the window as well as the row
    // (`checkInTokens`); with the row alone, this knob would set how often the
    // row falls due and nothing at all about how often the lead hears.
    ...(ctx.checkInMs !== undefined ? { checkInRepeatMs: ctx.checkInMs } : {}),
    escalate: (board, now) => escalations.onBoard(board, now),
    escalateFleet: (boards, now) => {
      // Two passes, each isolated, so one that throws costs only itself.
      try {
        waitingUnfiled.onTick(boards, now);
      } catch (err) {
        console.error('[stall] fleet escalation failed:', err);
      }
      // Boards on other servers, on the same clock: Team Lead holds no
      // stream there, so their own escalation cannot reach it.
      try {
        if (remoteEscalations && ctx.remoteBoards) {
          remoteEscalations.observe(ctx.remoteBoards.views(), now);
        }
      } catch (err) {
        console.error('[stall] remote escalation failed:', err);
      }
    },
    // Prod restarts at every merge; without this each deploy would re-fire one
    // wake per board over rows their leads had already been told about.
    stampFile: join(dataDir, STALL_NUDGE_STAMP_FILENAME),
  });
  // Its own subscription rather than a branch inside the SSE bridge above,
  // and the ordering is the reason: the bridge is installed before this
  // object exists, so reaching back at it from there would be a reference
  // into a variable that is not initialized yet on any event the store
  // manages to emit in between.
  taskStore.onEvent((ev) => {
    // The board moved, so its idle clock restarts. Read from the SAME choke
    // point every other subscriber reads, rather than from a second list of
    // "events that count as activity" — one that would silently fall behind
    // the store the first time a mutator is added.
    //
    // The exclusions live in `isBoardActivity`, for the same reason: `agent.*`
    // is liveness (attached / detached / heartbeat), and liveness is not the
    // board moving. Counting it made the wake self-cancelling, because the
    // only lead a nudge can be DELIVERED to is one holding a live stream —
    // which is precisely the session attaching and heartbeating. So the
    // pings that proved the lead was there also proved, to this clock, that
    // the board did not need it. `task.noted` — a turn ending — is the same
    // class.
    if (isBoardActivity(ev.type, eventActorId(ev))) readyNudger.noteActivity(ev.workspaceId, ev.ts);
    // An answer also disarms the lead's idle nudge. It sends no wake of its
    // own: `decision.answered` is on the lead's stream already, with the
    // words, the title and the links (`answerOnBoard` says why).
    if (ev.type === 'decision.answered') {
      readyNudger.answerOnBoard({ workspaceId: ev.workspaceId, actorId: ev.actor?.id });
    }
  });
  // A task's discussion lives in its body doc, but an agent working a board
  // watches the WORKSPACE channel, not each task's doc — so a comment that
  // only fans out on the doc's own stream reaches nobody who is working. The
  // same event also moves the row's comment count, which nothing else would
  // refresh (the store never changes, so no task.* event fires).
  //
  // EVERY other live doc needs the same bridge, for the same reason and with
  // one extra hop. `docStore.broadcastToDoc` fans out on `ws~<meta.workspaceId>`
  // — the GROUPING tag a diff review or folder bind sets — and a board link is
  // not that tag, so a plain attachment filed on a board reached that board's
  // agent never. Measured: a session with six docs under `watch_doc` and a
  // seat on the board heard nothing from any of them on the board channel, and
  // silence from a subscription you never made is indistinguishable from
  // nobody having commented.
  //
  // Resolution happens HERE, at BROADCAST time, against `workspace.docIds` —
  // nothing is registered when a doc is created. That is what makes "and
  // anything created later" true with no new call, no new field and no
  // migration: `fileUnderBoardWorkspace` already files every doc onto some
  // board, defaulting to Unfiled, so a doc that exists is a doc some board
  // holds.
  /** Does this comment author name this agent? Candidate-matched both ways,
   *  because the event's actor id and the attachment key demonstrably
   *  disagree in the field (see noteObservedWork in tasks.ts). */
  const commentAuthorIs = (agentId: string, author?: { id?: string; name?: string }): boolean => {
    if (!author) return false;
    const candidates = new Set<string>();
    for (const raw of [author.id, author.name]) {
      if (typeof raw !== 'string') continue;
      candidates.add(raw.trim().toLowerCase());
      for (const c of agentIdCandidates(raw)) candidates.add(c);
    }
    return candidates.has(agentId.trim().toLowerCase());
  };

  /**
   * The durable half of a comment's delivery (§ comment queue, mirrored from
   * voice): write one ADDRESSED row per owning agent before any frame goes
   * out, so a stream being down costs latency rather than the comment.
   *
   * Who owns a comment — the addressing decision, made here in one place:
   * the board's LEAD (declare-lead's contract is "everything on this board
   * reaches you") plus every agent whose DURABLE watch set holds
   * `ws:<workspaceId>` (the standing subscription that survives the stream
   * carrying it). Deliberately NOT per-doc watchers or "whoever attaches
   * first": attach and heartbeat — the only per-agent drains — are
   * board-scoped, and queuedVoice's missing lead-guard is the measured cost
   * of leaving a queue unaddressed. The author is excluded: an agent is not
   * owed a receipt for its own words.
   *
   * Only events that ARE a comment queue (thread.created / thread.replied,
   * which carry `comment`); resolve/reopen/suggestion verdicts are state
   * changes, not asks waiting on somebody.
   */
  const queueCommentRows = (
    workspaceId: string,
    docId: string,
    payload: WebhookPayload,
    /** The lead alone, skipping the board's durable watchers. */
    leadOnly = false,
  ): Map<string, string> => {
    const rows = new Map<string, string>();
    // The event test stays here as well as inside `commentOfEvent` because it
    // is what narrows the payload union — `threadId` below exists only on the
    // thread frames. Which COMMENT the event names is `commentOfEvent`,
    // shared with the receipt stamp so the queue and the tick cannot come to
    // name different comments.
    if (payload.event !== 'thread.created' && payload.event !== 'thread.replied') return rows;
    const comment = commentOfEvent(payload);
    if (!comment) return rows;
    // A comment that names who it is for goes to the agents it names and to
    // nobody else: not the lead, not the board's watchers.
    const named = namedAgents(payload);
    const addressees = new Set<string>(
      named ?? (leadOnly ? [] : agentWatches.agentsWatching(`ws:${workspaceId}`)),
    );
    const lead = taskStore.getWorkspace(workspaceId)?.leadAgentId;
    if (lead && !named) addressees.add(lead);
    for (const agentId of addressees) {
      if (commentAuthorIs(agentId, comment.author)) continue;
      const id = taskStore.queueComment(workspaceId, {
        agentId,
        docId,
        threadId: payload.threadId,
        event: payload.event,
        author: { id: comment.author.id, name: comment.author.name },
        text: comment.text,
        payload,
      });
      if (id !== false) rows.set(agentId, id);
    }
    return rows;
  };

  /** The agent ids an addressed comment names, or null when it names no
   *  agent: an ordinary comment, a tag of people only, or @all, each
   *  delivered to the board's agents as before. Tagging a person must not
   *  silence the agents working the thread (lead's decision, 3 Dec); only a
   *  tag of a specific agent narrows delivery to that agent. */
  const namedAgents = (payload: WebhookPayload): string[] | null => {
    if (payload.event !== 'thread.created' && payload.event !== 'thread.replied') return null;
    const agents = (commentOfEvent(payload)?.addressedTo ?? [])
      .filter((a) => a.kind === 'agent')
      .map((a) => a.id);
    return agents.length > 0 ? agents : null;
  };

  /** Board-channel options for a comment: an addressed one reaches pages
   *  and the agents it names (`SseBus.broadcast`'s `agentAudience`). */
  const audienceOf = (payload: WebhookPayload): { agentAudience?: string[] } => {
    const named = namedAgents(payload);
    return named ? { agentAudience: named } : {};
  };

  /**
   * Each person an addressed comment names hears it on their own channel,
   * `person~<identityId>`, whatever board or page they have open. The frame
   * carries the comment and where it is, not the doc's metadata: the channel
   * is opened by the person's own proof (`routes/upgrade-stream.ts`), and a
   * share visitor's board frames are redacted on a path this one skips.
   */
  const tellAddressedPeople = (
    workspaceId: string | undefined,
    docId: string,
    payload: WebhookPayload,
  ): void => {
    if (payload.event !== 'thread.created' && payload.event !== 'thread.replied') return;
    const comment = commentOfEvent(payload);
    if (!comment?.addressedTo) return;
    const docTitle = (payload as { docTitle?: unknown }).docTitle;
    for (const who of comment.addressedTo) {
      if (who.kind !== 'person' || who.id === comment.author.id) continue;
      const frame = {
        event: 'comment.addressed',
        ...(workspaceId ? { workspaceId } : {}),
        docId,
        ...(typeof docTitle === 'string' ? { docTitle } : {}),
        threadId: payload.threadId,
        commentId: comment.id,
        author: { id: comment.author.id, name: comment.author.name },
        text: comment.text,
        addressedTo: comment.addressedTo,
      };
      sse.broadcast(`person~${who.id}`, frame);
    }
  };

  /** An addressee holding the board stream just received (or is receiving)
   *  the live frame: start its ack grace, so the next heartbeat does not
   *  immediately re-send what is already in flight. */
  const markCommentRowsEmitted = (workspaceId: string, rows: Map<string, string>): void => {
    if (rows.size === 0) return;
    const on = sse.agentsOn(`ws~${workspaceId}`);
    for (const [agentId, rowId] of rows) {
      if (on.has(agentId)) taskStore.markCommentEmitted(workspaceId, rowId);
    }
  };

  /**
   * The RECEIPT half of a comment's delivery: the second tick.
   *
   * The queue above is about not LOSING a comment; this is about the author
   * being able to see that it landed. It runs after the frames have gone out,
   * asks `handedToAgent` whether any session other than the author is holding
   * one of the channels the comment went out on, and stamps the comment when
   * one is.
   *
   * Write-once and silent when nothing changed — `markCommentDelivered`
   * answers `already` for a comment that is stamped, so a second frame about
   * the same comment costs a map read and tells nobody. The frame it does
   * send is for PAGES only (`skipAgentStreams`): a board reads its discussion
   * over REST and would otherwise never learn, while an agent has no use at
   * all for the news that it was handed something it was just handed.
   */
  const stampReceipt = (
    docId: string,
    payload: WebhookPayload,
    channels: string[],
    /** Channels that count toward delivery but are not told about it. */
    quiet: ReadonlySet<string> = new Set(),
  ): void => {
    if (payload.event !== 'thread.created' && payload.event !== 'thread.replied') return;
    const comment = commentOfEvent(payload);
    const threadId = payload.threadId;
    if (!comment || threadId === undefined) return;
    const delivered = handedToAgent(channels, {
      agentsOn: (channel) => sse.agentsOn(channel),
      isAuthor: (agentId) => commentAuthorIs(agentId, comment.author),
    });
    if (!delivered) return;
    recordDelivery(
      { docId, threadId, commentId: comment.id, channels, at: Date.now() },
      {
        markDelivered: (d, t, c, at) => docStore.docThreads.markCommentDelivered(d, t, c, at),
        announce: (channel, frame) => {
          if (!quiet.has(channel)) {
            sse.broadcastTransient(channel, frame, { skipAgentStreams: true });
          }
        },
      },
    );
  };

  /**
   * The product-feedback doc's comments, to the lead of the board that owns
   * it (`feedback-owner.ts`) when that board does not hold the doc. Any other
   * board that holds it (Unfiled, say) has already had the normal fan-out
   * above, and may have no lead. Lead only: the board's other watchers are not
   * owed product feedback. Addressed rather than broadcast: the doc is not on
   * that board, so a page or share visitor on the board's channel must not
   * receive it. Answers the channel when an addressee holds it, so the
   * receipt counts it without announcing on it; otherwise null.
   */
  const deliverToFeedbackOwner = (
    owner: string,
    docId: string,
    payload: WebhookPayload,
  ): string | null => {
    const rows = queueCommentRows(owner, docId, payload, true);
    const reached = sse.sendToAgents(`ws~${owner}`, [...rows.keys()], payload, (agentId) => ({
      ...payload,
      workspaceId: owner,
      commentQueueId: rows.get(agentId),
    }));
    markCommentRowsEmitted(owner, rows);
    return reached.size > 0 ? `ws~${owner}` : null;
  };

  const onLiveDocEvent = (docId: string, payload: WebhookPayload): void => {
    slowComments.onDocEvent(docId, payload);
    const rowId = taskIdOfBodyDoc(docId);
    if (rowId) {
      // A `task:` doc belongs to a task OR to a goal — one prefix, two kinds
      // of row (see `ensureGoalBody`). Asking only `getTask` returned
      // undefined for every goal and took the early return, so a comment on a
      // goal reached nobody: no board broadcast, no agent watching the
      // workspace, no projection refresh to update the count.
      const workspaceId =
        taskStore.getTask(rowId)?.workspaceId ?? taskStore.getGoalRow(rowId)?.workspaceId;
      if (!workspaceId) return;
      const rows = queueCommentRows(workspaceId, docId, payload);
      sse.broadcast(
        `ws~${workspaceId}`,
        payload,
        (who) => {
          const rowId = who.agentId ? rows.get(who.agentId) : undefined;
          return rowId ? { ...payload, workspaceId, commentQueueId: rowId } : undefined;
        },
        audienceOf(payload),
      );
      tellAddressedPeople(workspaceId, docId, payload);
      markCommentRowsEmitted(workspaceId, rows);
      stampReceipt(docId, payload, [docId, `ws~${workspaceId}`]);
      // Task path only: a plain doc thread moves no row, so refreshing the
      // projection for it would be a board-wide rewrite that changes nothing.
      // And only this row: a comment moves its own count and nothing else's.
      taskProjection.refresh(workspaceId, [rowId]);
      return;
    }
    // Exactly one hop from review to board — the same non-transitive rule
    // `shareWorkspacesOf` spells out, so what an agent HEARS about a review
    // and what a share visitor may OPEN in it cannot drift apart.
    const attachmentId = attachmentIdOf(docStore.peekMeta(docId) ?? {});
    // Every board this doc hangs on, gathered BEFORE the stamp: the write is
    // write-once, so stamping inside the loop would announce to whichever
    // board came first and leave every other board's open pages on one tick
    // until they reloaded.
    const boards = [...boardsForDoc(docId)];
    for (const board of boards) {
      const rows = queueCommentRows(board, docId, payload);
      // doc-store.ts already broadcast on the review's own channel; a second
      // send here would deliver the same comment twice to one listener. The
      // review frames carried no row id, so those rows are acked off the
      // grace-window redelivery instead — late receipt beats double frame.
      if (board !== attachmentId) {
        sse.broadcast(
          `ws~${board}`,
          payload,
          (who) => {
            const rowId = who.agentId ? rows.get(who.agentId) : undefined;
            return rowId ? { ...payload, workspaceId: board, commentQueueId: rowId } : undefined;
          },
          audienceOf(payload),
        );
      }
      markCommentRowsEmitted(board, rows);
    }
    tellAddressedPeople(boards[0], docId, payload);
    const channels = [docId, ...boards.map((b) => `ws~${b}`)];
    // The product-feedback doc's owner board's lead hears it here whether or
    // not it watched the doc, unless that board already holds the doc.
    const owner = docId === BOARD_FEEDBACK_DOC_ID ? feedbackOwnerBoard() : null;
    const quiet =
      owner && !boards.includes(owner) ? deliverToFeedbackOwner(owner, docId, payload) : null;
    if (quiet) stampReceipt(docId, payload, [...channels, quiet], new Set([quiet]));
    else stampReceipt(docId, payload, channels);
  };

  return {
    leadPresence,
    readyNudger,
    stallNudger,
    onLiveDocEvent,
    slowComments,
    keepMoving,
    stopListeningAnnouncer: () => listeningAnnouncer.stop(),
    deadBoard: (workspaceId) => escalations.deadBoard(workspaceId),
    holdByRemoteTeamLead: (workspaceId, deadSince) =>
      escalations.holdByRemoteTeamLead(workspaceId, deadSince, Date.now()),
  };
}
