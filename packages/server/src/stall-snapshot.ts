/**
 * Everything the stall pass reads off one board beside the verdict itself:
 * the held review items on both surfaces, a person's unanswered doc
 * questions, the asked-back items, the board's pulse, and the UI gate's
 * changed-file reads from each builder's worktree. `stallSnapshot` folds
 * them with `stallVerdict` into the one `StallSnapshot` the nudger wakes on.
 * Lifted out of `stall-wiring.ts` whole; `readChangedWork` is the timer's
 * read-ahead, which `createStallWiring` calls from the nudger's `prepare`.
 */

import { isReviewPayloadHeld, reviewAnswered } from '@claude-workspaces/core';
import { changedFilesInWorktree, changedFilesInWorktreeAsync } from './git-diff.ts';
import { REVIEW_GATE_RELEASE_MS } from './review-gate.ts';
import { pendingQuestionOf } from './review-items/queries.ts';
import { STALL_ESCALATION_ACTOR } from './stall-escalation.ts';
import {
  type AskedBackRow,
  HELD_ITEM_DEFAULT_MS,
  type HeldItemInput,
  STALL_QUIET_DEFAULT_MS,
  type StallVerdict,
  overdueAskedBack,
  overdueHeldItems,
} from './stall-gate.ts';
import { type StallSnapshot } from './stall-nudge.ts';
import type { StallWiringContext } from './stall-wiring-context.ts';
import { taskBodyDocId } from './task-projection.ts';
import { type BoardWorkspace, LEGACY_REVIEW_ITEM_ID } from './tasks.ts';
import { type ChangedWork, collectUngatedUiRows } from './ui-review-gate.ts';
import {
  UNANSWERED_THREAD_DEFAULT_MS,
  type UnansweredThreadInput,
  overdueUnansweredThreads,
  personAwaitingReply,
} from './unanswered-thread.ts';

/** The slice of the wiring's context the snapshot reads, plus the verdict
 *  it folds in and the clock both judge against. */
export type StallSnapshotContext = Pick<
  StallWiringContext,
  | 'taskStore'
  | 'docStore'
  | 'dispatches'
  | 'capSummary'
  | 'reviseCallFor'
  | 'releaseUnrevisedHold'
  | 'heldReviewItemMs'
  | 'heldReleaseMs'
  | 'stallNudgeQuietMs'
  | 'unansweredThreadMs'
> & {
  stallNow: () => number;
  stallVerdict: (workspace: BoardWorkspace) => StallVerdict;
};

export interface StallSnapshotReads {
  stallSnapshot: (
    workspace: BoardWorkspace,
    prepared?: ReadonlyMap<string, ChangedWork | undefined>,
  ) => StallSnapshot;
  readChangedWork: () => Promise<Map<string, ChangedWork | undefined>>;
}

export function createStallSnapshot(ctx: StallSnapshotContext): StallSnapshotReads {
  const { taskStore, docStore, dispatches, capSummary, reviseCallFor, stallNow, stallVerdict } =
    ctx;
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
    const open = dispatches
      .list()
      // A builder on another machine has no checkout here to read.
      .flatMap((d) =>
        d.worktreePath === undefined ? [] : [{ ...d, worktreePath: d.worktreePath }],
      );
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
  return { stallSnapshot, readChangedWork };
}
