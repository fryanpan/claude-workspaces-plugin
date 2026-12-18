/**
 * One board as the stall loop reads it (`stallVerdict`), lifted out of
 * `stall-wiring.ts` whole. `createStallWiring` builds it once and hands it
 * to `stall-snapshot.ts`; nothing else calls it.
 */

import { isReviewPayloadGated, pendingDeclaration } from '@claude-workspaces/core';
import { type AnsweredAsk, type Lift, liftOf } from './blockage-lift.ts';
import { hasOpenBuilder } from './dispatch-registry.ts';
import type { ReviewItemRow } from './keep-moving.ts';
import { isReviewItemOnQueue } from './review-items/queries.ts';
import { STALL_ESCALATION_ACTOR } from './stall-escalation.ts';
import { type StallVerdict, evaluateStalls } from './stall-gate.ts';
import type { StallWiringContext } from './stall-wiring-context.ts';
import { taskBodyDocId } from './task-projection.ts';
import { buildQueue } from './task-queue.ts';
import { type BoardWorkspace, DEFAULT_PARALLELISM_CAP, type Task } from './tasks.ts';
import { noteClocks as buildNoteClocks, ownerNamesFrom } from './waiting-unfiled.ts';

/**
 * How far apart a note's own timestamp and the `updatedAt` its arrival
 * stamped may be and still be ONE action. The note carries the poster's clock
 * and the stamp the store's, so they differ by the request's flight time.
 * Five seconds, the same number and the same argument as
 * `EVENT_TICK_EPSILON_MS` in `keep-moving.ts`.
 */
const NOTE_STAMP_EPSILON_MS = 5_000;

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

/** The slice of the wiring's context the verdict reads, plus its clock. */
export type StallVerdictContext = Pick<
  StallWiringContext,
  | 'taskStore'
  | 'taskProjection'
  | 'docStore'
  | 'dispatches'
  | 'stallNudgeQuietMs'
  | 'checkInMs'
  | 'stallBuilderSilentMultiplier'
> & { stallNow: () => number };

export function createStallVerdict(
  ctx: StallVerdictContext,
): (workspace: BoardWorkspace) => StallVerdict {
  const { taskStore, taskProjection, docStore, dispatches, stallNow } = ctx;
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
    // degraded signal must not loosen detection. A builder on another machine
    // is on the same clock, from its registration (`hasOpenBuilder`). The
    // registry is fleet-wide
    // rather than per-board; task ids are opaque and unique, so a foreign
    // board's ids simply never match.
    const watchingDispatchTaskIds = new Set(
      dispatches
        .list()
        .filter(hasOpenBuilder)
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
  return stallVerdict;
}
