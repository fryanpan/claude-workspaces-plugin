/**
 * The task store, wired to the rest of the server: the store's events onto
 * the SSE bus, the readers it asks the doc store, the seed board, the
 * done-artifact check, the two clock loops that file and archive rows, and
 * the one function that rewrites a task's body.
 *
 * Each export is lifted verbatim out of `createServer`, which calls them in
 * the order the blocks used to sit in. That order is load-bearing for the
 * store subscriptions: listeners run in the order they were added.
 */
import { type User, isReviewPayloadGated, pendingDeclaration } from '@claude-workspaces/core';
import { ARTIFACT_CHECK_ACTOR, ArtifactChecker } from './artifact-check.ts';
import type { DocStore } from './doc-store.ts';
import { scanSettledDocRefs } from './refs-backfill.ts';
import { listArchivedReviews, readDocArchiveManifest } from './review-archive.ts';
import { isAnalyticsOnlyEvent } from './review-items/analytics.ts';
import { SEED_ACTOR, applySeedBoard, seedBoardMarker } from './seed-board.ts';
import type { ServerOptions } from './server-options.ts';
import type { ShareLinks } from './share/share-links.ts';
import type { SseBus } from './sse.ts';
import { AUTO_ARCHIVE_ACTOR, DoneTaskArchiver } from './task-auto-archive.ts';
import { type TaskProjection, taskBodyDocId } from './task-projection.ts';
import { type RunOutputSource, observeRunOutput } from './task-run-output.ts';
import { observeScheduledWake } from './task-scheduled-wake.ts';
import { SCHEDULER_ACTOR, createTaskScheduler } from './task-scheduler.ts';
import type { Task, TaskStore } from './tasks.ts';

/** The store's events onto the board channel, and the two delivery probes. */
export function wireTaskEventStreams(ctx: {
  taskStore: TaskStore;
  sse: SseBus;
  scoreEffortEstimate: (task: Task) => void;
}): void {
  const { taskStore, sse, scoreEffortEstimate } = ctx;
  // Effort-estimate scoring: re-score a ticket in the background whenever
  // its words — or its goal — change. `task.created`, `task.retitled` and
  // `task.body_edited` are the three doors a title or a body move through —
  // `applyTitle`'s own doc names the seven routes that converge on them —
  // so subscribing here rather than at each route is what makes every one
  // of those routes get scoring for free, batch creation included.
  // `task.regrouped` is the fourth: the goal's own title is part of what the
  // scorer weighs (see `scoreEffortEstimate` above), so moving a ticket to a
  // DIFFERENT goal is a change to the scorer's input even when the title and
  // body never moved. `task.regrouped` also fires on a pure reorder within
  // the same goal (order changed, goal did not) — `fromGoal !== toGoal` is
  // what tells the two apart, so a reorder alone triggers no extra call.
  taskStore.onEvent((ev) => {
    if (ev.type === 'task.created') {
      scoreEffortEstimate(ev.task);
      return;
    }
    if (
      ev.type === 'task.retitled' ||
      ev.type === 'task.body_edited' ||
      (ev.type === 'task.regrouped' && ev.fromGoal !== ev.toGoal)
    ) {
      const task = taskStore.getTask(ev.taskId);
      if (task) scoreEffortEstimate(task);
    }
  });
  // Every store event rides the existing SSE pipeline on the workspace
  // channel (`ws~<workspaceId>`, the same channel doc thread events use for
  // reviews) — no new transport (§3.6). The audit log
  // append happens inside the store's emit, not here.
  //
  // ONE exclusion: `task.noted` never rides the stream. An attached MCP
  // child relays every task.* frame it has no line for as a channel message
  // to its session, so a broadcast note would wake every other agent on the
  // board once per turn of the agent that posted it — and two agents each
  // holding a row would wake each other without end. Nothing on the stream
  // needs it: the ydoc projection carries the notes and the audit log has
  // the event. Excluded here, on the server, because a bundle-side filter
  // only takes effect for sessions that have restarted onto it.
  //
  // `dispatch.requested` is excluded for the same reason and by the same
  // argument: it is a timing marker for the audit log, nothing on any surface
  // reads it, and relaying it would spend a wake turn of every other agent on
  // the board every time the lead started a builder. The measurement it exists
  // for is read out of `events.jsonl` after the fact, so the stream is not a
  // path it needs.
  //
  // `review_item.viewed` is the third, and it is the same rule stated for
  // measurement rather than for noise: an event that exists for analytics
  // does not reach a listening agent. A person opening a card changes no task
  // and no status, and no page reads the frame either — the board POSTs the
  // beacon and never listens for it. `ANALYTICS_ONLY_EVENTS` in
  // `review-items/analytics.ts` holds the list and says why
  // `review_item.answered` is not on it.
  taskStore.onEvent((ev) => {
    if (ev.type === 'task.noted' || ev.type === 'dispatch.requested') return;
    if (isAnalyticsOnlyEvent(ev.type)) return;
    const { type, ...rest } = ev;
    // An automatic archive of done work tells no agent anything it can act
    // on, and a pass archives up to fifty rows: pages hear it, agent streams
    // do not, and it skips the replay buffer so a pass cannot push the
    // board's last 200 real events out of it. A page that missed one reads
    // the row off the projection anyway.
    if (ev.type === 'task.archived' && ev.actor.id === AUTO_ARCHIVE_ACTOR.id) {
      sse.broadcastTransient(
        `ws~${ev.workspaceId}`,
        { event: type, ...rest },
        {
          skipAgentStreams: true,
        },
      );
      return;
    }
    sse.broadcast(`ws~${ev.workspaceId}`, { event: type, ...rest });
  });
  // The second half of the liveness gate, and the half a time window cannot
  // supply: a delivery rides `ws~<workspaceId>`, so if nobody holds that
  // stream it lands nowhere. An agent that died thirty seconds after its last
  // write is still inside every freshness window and is already gone; only
  // the open socket knows.
  //
  // This can only ever make the gate MORE conservative — the store ANDs it
  // with observed freshness, so a subscriber alone never counts as live.
  // That direction is deliberate and it is the safe one: browsers watch the
  // same channel as agents, so a probe read as sufficient would let an open
  // tab impersonate a working agent, and the utterance would be broadcast to
  // a listener that cannot act on it and lost. Queued is late; delivered to
  // nobody is gone.
  taskStore.setDeliveryProbe((workspaceId) => sse.count(`ws~${workspaceId}`) > 0);
  // …and the stronger, agent-specific form of the same question. `count`
  // cannot tell an agent from a browser tab, so it may only ever narrow a
  // delivery decision; this one is keyed by the agentId the agent's own MCP
  // child puts on its stream, so it may widen one.
  taskStore.setAgentStreamProbe((workspaceId, agentId) =>
    sse.agentsOn(`ws~${workspaceId}`).has(agentId),
  );
}

/** Apply the deploy settings' seed board, once, at boot. */
export function applySeedBoardAtBoot(ctx: {
  opts: Pick<ServerOptions, 'seedBoard'>;
  taskStore: TaskStore;
  taskProjection: TaskProjection;
  shareLinks: ShareLinks;
  dataDir: string;
}): void {
  const { opts, taskStore, taskProjection, shareLinks, dataDir } = ctx;
  // The board the deploy settings name, and the people let into it.
  if (opts.seedBoard) {
    try {
      const seeded = applySeedBoard(opts.seedBoard, {
        listWorkspaces: () => taskStore.listWorkspaces(),
        createWorkspace: (name) => taskStore.createWorkspace(name),
        ensureWorkspace: (id) => taskProjection.ensureWorkspace(id),
        renameWorkspace: (id, name) => {
          const r = taskStore.renameWorkspace(id, name, { actor: SEED_ACTOR });
          if (!r.ok) throw new Error(`rename refused: ${r.error}`);
        },
        shareLinks,
        marker: seedBoardMarker(dataDir),
      });
      console.log(
        `[feedback] seed board ${seeded.workspaceId}: ${seeded.created ? 'created' : seeded.renamed ? 'renamed' : 'present'}, ${seeded.added.length} address(es) added`,
      );
      if (seeded.notOurs.length > 0) {
        console.warn(
          `[feedback] seed board: ${seeded.notOurs.length} other board(s) share its name and were left untouched: ${seeded.notOurs.join(', ')}`,
        );
      }
    } catch (e) {
      console.error(`[feedback] seed board not applied: ${e instanceof Error ? e.message : e}`);
    }
  }
}

/** What the store asks the doc store, and what a settled doc edit tells it. */
export function wireTaskStoreReaders(ctx: {
  taskStore: TaskStore;
  docStore: DocStore;
  taskProjection: TaskProjection;
}): void {
  const { taskStore, docStore, taskProjection } = ctx;
  // Provenance stamping at the store's one choke point: every create whose
  // origin names a doc records the doc's settled content revision, whichever
  // route (or the meeting capture) filed it.
  taskStore.setDocRevisionReader((docId) => docStore.settledContentRevision(docId));
  // When a doc last changed, for a rule that runs on that (scheduled-tasks.md).
  taskStore.setDocActivityReader((docId) => docStore.catalog.activityAt(docId));
  // The OTHER way to ask a person, made visible to the readiness gate.
  //
  // `add_review_item` writes into `task.reviews`, which the store reads
  // itself. `create_thread(docId: 'task:<id>', review)` writes a payload onto
  // a comment in the ticket's body doc, which the store cannot see — so a row
  // whose only open question was filed that way counted as having none, and
  // was nudged as idle and reported as stalled against the agent that
  // correctly filed and correctly stopped. Both tools are documented as ways
  // to ask, so the gate learns to read both rather than one being retired.
  //
  // `pendingDeclaration` is the house predicate, not a second rule written
  // here: an OPEN thread, its newest un-withdrawn review payload, unanswered.
  // A GATED payload — held, or still being judged — is skipped for the same
  // reason a gated ticket item is left out of `open` (`isReviewItemOnQueue`):
  // nobody was shown it, so it cannot excuse the row. `isReviewPayloadGated`
  // is the queue's own spelling of that; this used to test `held` alone and
  // count an item mid-judgement as open.
  taskStore.setThreadAskReader((taskId) => {
    let open = 0;
    // `peekThreads`: the stall pass asks this of every row every ten
    // minutes, and a count must not bring the row's doc back into memory.
    for (const thread of docStore.peekThreads(`task:${taskId}`, { status: 'open' })) {
      const pending = pendingDeclaration(thread);
      if (pending?.review && !isReviewPayloadGated(pending.review)) open += 1;
    }
    return open;
  });
  // …and the return half: a settled edit burst on a doc flags the open rows
  // derived from an earlier revision of it. Flagging emits no store event
  // (§3.6's table is exhaustive), so the projection refresh happens here,
  // the same pattern as the links route.
  docStore.onContentRevision = (docIds, revision) => {
    const touched = new Set(taskStore.flagStaleFromDocEdit(docIds, revision));
    // The settled doc's prose is the linkage record: any task/goal link the
    // edit wrote (or that was never mined) becomes a structured ref now, so
    // the Docs field on the row side stays true without a second call. Ids
    // arrive as canonical + alias; scanning the first that resolves scans
    // the one doc they both name.
    const scanned = new Set<string>();
    for (const docId of docIds) {
      const canonical = docStore.resolveDocId(docId);
      if (scanned.has(canonical)) continue;
      scanned.add(canonical);
      for (const wsId of scanSettledDocRefs(docStore, taskStore, canonical)) touched.add(wsId);
    }
    for (const workspaceId of touched) {
      taskProjection.ensureWorkspace(workspaceId);
    }
  };
}

/** Install the done-artifact check on the store. */
export function wireArtifactChecker(ctx: {
  taskStore: TaskStore;
  docStore: DocStore;
  taskProjection: TaskProjection;
  dataDir: string;
  opts: Pick<ServerOptions, 'artifactCheckFetch' | 'artifactCheckTimeoutMs'>;
}): void {
  const { taskStore, docStore, taskProjection, dataDir, opts } = ctx;
  // The done-artifact check (artifact-check.ts): a move to done gets the
  // row's links verified after the transition commits — a dead PR link or a
  // vanished doc surfaces as a system comment on the task's discussion, the
  // park-note pattern. Advisory end to end: nothing here can block, slow, or
  // fail a transition, and a lookup that cannot answer stays quiet.
  const artifactChecker = new ArtifactChecker({
    getTask: (id) => taskStore.getTask(id),
    record: (id, result) => void taskStore.recordArtifactCheck(id, result),
    // A doc exists if a live doc holds it or an archive manifest does —
    // archiving is the board's reversible removal, so a retired doc still
    // counts as delivered. Review members archive under a set manifest, not
    // a per-doc one, so both archive shapes are consulted.
    docStatus: (docId) => {
      if (docStore.list().some((m) => m.docId === docId)) return 'live';
      if (readDocArchiveManifest(dataDir, docId) !== null) return 'archived';
      if (listArchivedReviews(dataDir).some((m) => m.docIds.includes(docId))) return 'archived';
      return 'missing';
    },
    postMissingNote: async (task, text) => {
      taskProjection.ensureTaskBody(task);
      // Same actor-shape cast as the park migration's comment: the server's
      // own identity, rendered as a known author rather than an anonymous one.
      await docStore.postComment(
        taskBodyDocId(task.id),
        null,
        { ...ARTIFACT_CHECK_ACTOR, kind: 'known' } as unknown as User,
        text,
        { kind: 'subject' },
        // Machine-written and short: not worth an outbound summary call.
        { generate: false },
      );
    },
    ...(opts.artifactCheckFetch !== undefined ? { fetchImpl: opts.artifactCheckFetch } : {}),
    ...(opts.artifactCheckTimeoutMs !== undefined
      ? { timeoutMs: opts.artifactCheckTimeoutMs }
      : {}),
    log: (line) => console.error(line),
  });
  artifactChecker.install(taskStore);
}

/** The scheduled-task loop and the done-task archive. Built here, armed by
 *  `createServer` once the port is bound. */
export function wireTaskClocks(ctx: {
  taskStore: TaskStore;
  docStore: DocStore;
  sse: SseBus;
  opts: Pick<ServerOptions, 'schedulerNow' | 'doneArchive'>;
  spawnerAgentId: string | undefined;
  /** Read per tick: the Library's context is built after this is. */
  runOutputSource: () => RunOutputSource;
}) {
  const { taskStore, docStore, sse, opts, spawnerAgentId, runOutputSource } = ctx;
  const taskScheduler = createTaskScheduler(taskStore, {
    ...(opts.schedulerNow !== undefined ? { now: opts.schedulerNow } : {}),
    observers: [
      // The wake rides the same addressed delivery the two nudgers use, and
      // reaches the spawner on whichever board it holds a stream.
      observeScheduledWake(
        taskStore,
        {
          canReach: (workspaceId, agentId) => sse.agentsOn(`ws~${workspaceId}`).has(agentId),
          send: (workspaceId, agentId, frame) =>
            sse.sendToAgent(`ws~${workspaceId}`, agentId, { ...frame }),
          ...(spawnerAgentId !== undefined ? { spawnerAgentId } : {}),
          report: (message) => console.error(message),
        },
        SCHEDULER_ACTOR,
      ),
      // A declared output folder's new files reach Home as one item per run.
      // The Library's context is built further down; a tick reads it late.
      observeRunOutput(
        taskStore,
        {
          files: (ws) => runOutputSource().files(ws),
        },
        SCHEDULER_ACTOR,
        (message) => console.error(message),
      ),
    ],
  });
  // Done tasks archive themselves after a day (task-auto-archive.ts). A fourth
  // clock loop; it reads a row's threads through `peekThreads`, which loads
  // no doc.
  const doneArchiver = new DoneTaskArchiver({
    listWorkspaces: () => taskStore.listWorkspaces(),
    listTasks: (ws) => taskStore.listTasks(ws),
    reviewState: (id) => taskStore.reviewState(id),
    listReviewItems: (id) => taskStore.listReviewItems(id),
    archiveTask: (id, o) => taskStore.archiveTask(id, o),
    openThreadCount: (id) => docStore.peekThreads(`task:${id}`, { status: 'open' }).length,
    ...(opts.doneArchive?.now !== undefined ? { now: opts.doneArchive.now } : {}),
    ...(opts.doneArchive?.delayMs !== undefined ? { delayMs: opts.doneArchive.delayMs } : {}),
  });
  return { taskScheduler, doneArchiver };
}

export function createRewriteTaskBody(ctx: {
  taskStore: TaskStore;
  docStore: DocStore;
  taskProjection: TaskProjection;
}) {
  const { taskStore, docStore, taskProjection } = ctx;
  /**
   * Rewrite a task's description through its live `task:<id>` body doc, with
   * everything the act owes: the doc exists, the snapshot the board and
   * `next_tasks` read is fresh immediately rather than on the debounce, and —
   * when the caller said who it is — an attributed `task.body_edited` row.
   *
   * ONE function because there are TWO routes: `POST /api/tasks/:id/body` and
   * `POST /api/docs/task:<id>/content`. The second one used to reach
   * `docStore.docEdits.setDocContent` directly and got none of this, which is how a
   * rewrite through `set_doc_content` destroyed a capture with nothing
   * recorded while both the caller and the board saw success.
   *
   * The preservation into `quote` is deliberately NOT here. It lives at
   * `TaskStore.updateBodySnapshot`, the choke point every writer of a body
   * fragment passes through — including `find_and_replace` on the same docId
   * and a person typing on the board, neither of which comes through this
   * function. Putting it here would rebuild the exact gap being closed, one
   * layer up.
   */
  const rewriteTaskBody = (
    task: Task,
    markdown: string,
    opts: {
      actor?: { id: string; name: string; kind?: string };
      title?: string;
      reason?: string;
    },
  ): { ok: true } | { ok: false; error: string } => {
    const docId = taskProjection.ensureBodyDoc(task);
    const res = docStore.docEdits.setDocContent(docId, markdown);
    if (!res.ok) return res;
    taskProjection.flushBodySnapshot(task.id);
    // Attribution is the one half a route can lack: `POST /api/docs/:id/content`
    // has never required an author, and an audit row naming nobody is worse
    // than the honest absence of one. The words are safe either way — the
    // snapshot flush above has already preserved them.
    if (opts.actor) {
      taskStore.noteBodyEdited(task.id, {
        actor: opts.actor,
        ...(opts.title ? { title: opts.title } : {}),
        ...(opts.reason ? { reason: opts.reason } : {}),
      });
    }
    return { ok: true };
  };
  return rewriteTaskBody;
}
