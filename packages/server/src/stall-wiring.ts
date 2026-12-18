/**
 * The stall / ready-work wiring: one documented subsystem
 * (docs/architecture/stall-detection.md) lifted whole out of `createServer`.
 *
 * What is composed here is everything between the board and the two nudgers:
 * the lead-presence monitor, both `Nudger` objects, the escalations and
 * watchers that ride the stall tick, and the store subscription that feeds
 * the ready clock. They are one reading: every one of them answers "is this
 * board moving, and who has to be told".
 *
 * The readings the nudgers wake on are built in their own modules and
 * composed here, in the position each held when this was one file:
 * `ready-work-snapshot.ts` (one board as the ready wake reads it),
 * `stall-verdict.ts` (which rows have stopped moving), `stall-snapshot.ts`
 * (the verdict folded with the held items, unanswered questions and the UI
 * gate's worktree reads), and `comment-queue-bridge.ts` (the delivery path
 * that puts a live doc's comments on the board channel). Their shared
 * context and this factory's handle are `stall-wiring-context.ts`.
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
import { ListeningAnnouncer } from './agent-listening.ts';
import { eventActorId } from './board-activity.ts';
import type { ThreadsAhead } from './doc-store.ts';
import { taskDeepLink } from './home-brief.ts';
import { KEEP_MOVING_VERDICTS_FILENAME, KeepMovingRecorder } from './keep-moving-verdict.ts';
import { createLeadPresenceMonitor } from './lead-presence.ts';
import {
  READY_IDLE_DEFAULT_MS,
  READY_NUDGE_STAMP_FILENAME,
  ReadyWorkNudger,
  isBoardActivity,
} from './ready-nudge.ts';
import { RemoteEscalations } from './remote-escalations.ts';
import {
  DONE_WHEN_READY_TOLD_FILENAME,
  DoneWhenReadyNudger,
} from './review-items/done-when-ready.ts';
import {
  STALL_ESCALATION_ACTOR,
  StallEscalations,
  type TeamLeadReach,
} from './stall-escalation.ts';
import { WaitingUnfiledEscalations } from './waiting-unfiled-escalation.ts';

import { createCommentQueueBridge } from './comment-queue-bridge.ts';
import { createReadyWorkSnapshot } from './ready-work-snapshot.ts';
import { SlowCommentWatch } from './slow-comments.ts';
import { STALL_NUDGE_STAMP_FILENAME, StallNudger, type StallSnapshot } from './stall-nudge.ts';
import { createStallSnapshot } from './stall-snapshot.ts';
import { createStallVerdict } from './stall-verdict.ts';
import type { StallWiring, StallWiringContext } from './stall-wiring-context.ts';
import { taskBodyDocId } from './task-projection.ts';
import { type ChangedWork } from './ui-review-gate.ts';

export type {
  CapSummary,
  ParallelismCapRead,
  StallWiring,
  StallWiringContext,
} from './stall-wiring-context.ts';

export function createStallWiring(
  ctx: StallWiringContext & { listeningGraceMs?: number },
): StallWiring {
  const { taskStore, docStore, sse, dataDir, boardsForDoc, backTargetFor } = ctx;
  const stallNow = ctx.stallNow ?? Date.now;

  /** One board as the nudger reads it — `ready-work-snapshot.ts`. */
  const readyWorkSnapshot = createReadyWorkSnapshot(ctx);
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
  const listeningAnnouncer = new ListeningAnnouncer(
    (frame) => sse.broadcastTransient(`ws~${frame.workspaceId}`, frame, { skipAgentStreams: true }),
    ctx.listeningGraceMs,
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
  /** One board as the stall loop reads it — `stall-verdict.ts`. */
  const stallVerdict = createStallVerdict({ ...ctx, stallNow });
  /** The rest of what the stall pass reads off a board, folded with the
   *  verdict — `stall-snapshot.ts`. */
  const { stallSnapshot, readChangedWork } = createStallSnapshot({
    ...ctx,
    stallNow,
    stallVerdict,
  });
  /** What the last `prepare` read, until the snapshot that follows it takes it.
   *  Unset outside the timer's path, so `nudgeStalls` reads git itself. */
  let preparedChangedWork: Map<string, ChangedWork | undefined> | undefined;
  /** The timed pass's read-ahead, held from `prepare` to `snapshot`. */
  let preparedThreads: ThreadsAhead | undefined;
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
  /** The comment-queue bridge — `comment-queue-bridge.ts`. */
  const onLiveDocEvent = createCommentQueueBridge({ ...ctx, slowComments });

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
