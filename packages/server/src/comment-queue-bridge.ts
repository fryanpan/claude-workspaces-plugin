/**
 * The comment-queue bridge: puts a live doc's comments on the board channel
 * of every board that holds the doc, writes one addressed queue row per
 * owning agent before any frame goes out, tells each person a comment names,
 * and stamps the receipt. Lifted out of `stall-wiring.ts`, where it lived
 * because the slow-comment watch is its only other reader; it is a delivery
 * path rather than a reading of the board. `DocStore` reaches it through the
 * late-bound `onLiveDocEvent` hook `createServer` installs.
 */

import { type WebhookPayload, agentIdCandidates, attachmentIdOf } from '@claude-workspaces/core';
import { commentOfEvent, handedToAgent, recordDelivery } from './comment-receipt.ts';
import { BOARD_FEEDBACK_DOC_ID } from './doc-ids.ts';

import { SlowCommentWatch } from './slow-comments.ts';
import type { StallWiringContext } from './stall-wiring-context.ts';
import { taskIdOfBodyDoc } from './task-projection.ts';

/** The slice of the wiring's context the bridge reads, plus the slow-comment
 *  watch it feeds every doc event. */
export type CommentQueueBridgeContext = Pick<
  StallWiringContext,
  | 'taskStore'
  | 'taskProjection'
  | 'docStore'
  | 'sse'
  | 'agentWatches'
  | 'boardsForDoc'
  | 'feedbackOwnerBoard'
> & { slowComments: Pick<SlowCommentWatch, 'onDocEvent'> };

export function createCommentQueueBridge(
  ctx: CommentQueueBridgeContext,
): (docId: string, payload: WebhookPayload) => void {
  const {
    taskStore,
    taskProjection,
    docStore,
    sse,
    agentWatches,
    boardsForDoc,
    feedbackOwnerBoard,
    slowComments,
  } = ctx;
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
  return onLiveDocEvent;
}
