/**
 * Never spend an agent's turn on an event that asks it for nothing.
 *
 * THE DEFECT. A person resolves a thread. The act carries no word —
 * `thread.resolved` is a status flip, and `channel-messages.ts` renders it
 * with an empty body for exactly that reason — so the MCP child woke the
 * agent, which read a line with nothing in it and learned that a click had
 * happened. Measured 2026-09-17 across the fleet's week, together with
 * `review_item.viewed`, at 3.3% of its wakes.
 *
 * WHY `review_item.viewed` IS NOT HERE, though it is the same kind of thing.
 * It is dropped in the SERVER, in the `taskStore.onEvent` fan-out, beside
 * `task.noted` and `dispatch.requested` — see `ANALYTICS_ONLY_EVENTS` in
 * `packages/server/src/review-items/analytics.ts`. That is the better home
 * whenever a drop is decidable from the event's NAME alone, because a
 * bundle-side filter only takes effect for sessions that have restarted onto
 * the new plugin, while a server-side one stops every attached session paying
 * the moment prod restarts. Two things that would normally argue the other way
 * do not apply to it: dropping at the fan-out means the frame never enters the
 * replay buffer either (so there is nothing for a reconnecting stream to leak
 * back), and the row carries no queue id, so no receipt is stranded. Nothing
 * in the browser reads it — `review-item-seen.ts` only WRITES the beacon.
 *
 * So the division is: a drop decidable from the name goes in the server fan-
 * out; a drop that needs the frame's own STATE goes here, because the child is
 * where that state is in hand. `thread.resolved` is the second kind — see the
 * carve-out below, which reads what the thread was carrying.
 *
 * The division has one exception, and `BOOKKEEPING_EVENTS` below says why it
 * is one: a frame a PAGE must still receive cannot be dropped at the fan-out
 * at all, and the server cannot always tell an agent's stream from a tab's.
 *
 * THIS IS NOT THE SELF-ECHO RULE, and the two must not be merged. Telling
 * them apart is one question — WHOSE act is it?
 *
 *   - `self-authored.ts` drops a frame because THIS SESSION caused it. The
 *     event may carry a great deal; the session already has it. Another
 *     agent's copy of the identical frame is delivered, because for them it
 *     is news. The rule reads the frame's ACTOR and nothing else.
 *   - This file drops a frame because the EVENT carries no request, whoever
 *     caused it. Nobody is delivered it — not a peer, not the lead, not the
 *     agent that filed the ask. The rule reads the frame's NAME (and, for a
 *     resolve, what the thread was carrying) and never its actor.
 *
 * So a frame is suppressed here on a property of the event and there on a
 * property of the session, and a reviewer can tell which rule dropped a wake
 * by asking whether anyone else got it.
 *
 * WHAT IS NOT LOST — the same answer as the self-echo rule, and for the same
 * reason. Nothing here touches the store or any read path. The thread's
 * `resolved` status is exactly where the next `list_threads`, `get_thread` or
 * `get_doc` will find it. The event becomes state the agent reads on its next
 * wake rather than a wake of its own.
 *
 * WHY IT IS A LIST AND NOT A PREFIX. A wrong suppression is silence, and an
 * agent cannot tell silence from "nothing happened". So members are named one
 * at a time with the reason each carries no ask; a family prefix would
 * silently swallow the next event added under it, which is the failure this
 * whole area exists to avoid. An event with no entry here wakes its reader.
 *
 * WHAT IS DELIBERATELY ABSENT, having been considered:
 *
 *   - `thread.reopened` — a reopen says the work is not done. That is a
 *     request, and it is the exact inverse of a resolve.
 *   - `review_item.withdrawn` — it DOES carry a request, for exactly one
 *     session: the agent that raised the ask. Its question went away. That
 *     is a third rule — who the request is FOR — and it needs the reader's
 *     identity, which this file's two arguments do not include. It lives in
 *     `review-item-line.ts` as `readsThisReviewItemEvent`, reading the
 *     `filedById` the server stamps, and `channel-messages.ts` asks it. The
 *     earlier draft of this change put the withdrawal on the list below and
 *     argued that a stalled-row wake covered the filer; it does not
 *     (`StallNudger.clockRows` takes a row carrying a second held or pending
 *     item off the clock entirely, and the wake addresses the row's holder
 *     rather than the ask's filer), so the filer would have waited on an ask
 *     that no longer existed.
 *   - `review_item.answered` — not here because the SERVER keeps it off the
 *     stream (`ANALYTICS_ONLY_EVENTS`): its name settles it, and no page reads
 *     it. Every ticket answer also emits `decision.answered`, which carries
 *     the words, and a doc-thread answer posts a `thread.replied`. Bryan,
 *     2026-10-27, after one answer woke its filer three times: "Why did you
 *     get three separate events? That seems like a waste of tokens".
 *   - `task.transitioned`, `task.regrouped`, `task.archived`,
 *     `task.retitled`, `task.body_edited`, `task.assigned` — each changes
 *     what the agent should be doing, not merely the record of what it did. A
 *     row archived, reassigned, moved to a different goal or rewritten under
 *     a working agent is news that agent has to act on, and a regroup that
 *     only reordered within a band is not separable from one that moved the
 *     row without reading `fromGoal` against `toGoal` here, which is a second
 *     copy of a rule that lives on the board.
 *   - `agent.attached` / `agent.detached` — a peer joining or leaving the
 *     board changes who can be handed work.
 *
 * The self-echo rule already covers the case where the acting session is the
 * reader for every one of those, which is what leaves this file needing only
 * the event whose CONTENT is empty for everybody.
 */

/** A comment as it rides a thread event, with the ask it may be carrying. */
interface ThreadComment {
  review?: {
    answeredAt?: unknown;
    answeredWith?: unknown;
    withdrawnAt?: unknown;
  };
}

/**
 * Might this thread have been carrying an ask that is still waiting on
 * somebody?
 *
 * A resolve RETIRES every review item on the thread —
 * `packages/core/src/review-item.ts` says so in as many words, and
 * `review-queue.ts` stops offering them the moment the status moves. So the
 * one resolve that is not bookkeeping is the one that closes an unanswered
 * ask: the agent that filed it is waiting, and nothing else in the server
 * will tell it that the question went away.
 *
 * Deliberately LOOSER than core's `pendingDeclaration`, and not a copy of it.
 * That function names the ONE live ask on a thread — newest by time, stepping
 * over withdrawn ones, `null` on a non-open thread — because a surface has to
 * pick a single item to offer. This asks only whether any unretired ask is
 * present at all, so an older declaration superseded by a newer answered one
 * still counts. The two rules disagree only in the direction of DELIVERING a
 * wake, which is the safe direction and the reason this is not worth an
 * import that would bind the renderer to a rule written for a different job.
 *
 * `undefined` — a payload with no readable thread on it — is a third answer
 * rather than a `false`: it means the question could not be asked, and the
 * caller delivers, exactly as `self-authored.ts` delivers a frame it cannot
 * attribute.
 */
function mayCarryAnOpenAsk(thread: unknown): boolean | undefined {
  if (!thread || typeof thread !== 'object') return undefined;
  const comments = (thread as { comments?: unknown }).comments;
  if (!Array.isArray(comments)) return undefined;
  return comments.some((c) => {
    const review = (c as ThreadComment | undefined)?.review;
    if (!review || typeof review !== 'object') return false;
    return (
      review.answeredAt === undefined &&
      review.answeredWith === undefined &&
      review.withdrawnAt === undefined
    );
  });
}

/**
 * The events whose NAME alone settles it — each a record of the transport
 * doing its job, carrying nothing the reader is being asked to act on.
 *
 * Each is here for its own reason, and the reason is why the list is named
 * one member at a time:
 *
 *   - `comment.delivered` — the second tick beside somebody's comment. It
 *     says a session was handed words it was just handed, which is news to
 *     the author's page and to nobody else.
 *   - `agent.listening` — a peer's presence circle appearing or
 *     disappearing. An agent cannot act on another session's socket.
 *   - `replay.gap` — see `frame-handler.ts`, which is where this one is
 *     asked and where what survives the drop is written down.
 *
 * WHY THE FIRST TWO ARE NOT IN THE SERVER, though both are name-decidable and
 * the division above sends a name-decidable drop there. Neither may leave the
 * fan-out: a page must still get them, and the server's existing "pages only"
 * mechanism — `skipAgentStreams` on `SseBus.broadcastTransient` — is exact
 * only where an agent's stream carries its `agentId`. `sse-mux.ts` registers
 * that on BOARD keys alone (`registersAgentId`), deliberately, so the doc
 * channel a `comment.delivered` also goes out on reaches an agent's stream
 * looking exactly like a browser tab's. The server cannot tell them apart;
 * the child knows what it is. `agent.listening` rides board channels only and
 * is already skipped there — it is named here as the second half of one rule
 * rather than left resting on where it happens to be broadcast today.
 */
const BOOKKEEPING_EVENTS = new Set([
  'comment.delivered',
  'agent.listening',
  'replay.gap',
  // A mock's page changed, which its open pages redraw. The agent that changed
  // it hears this too, and the frame names nobody and says nothing.
  'mockup.updated',
  // A page's list going stale (`packages/server/src/page-nudges.ts`). Sent to
  // pages only, but a review set's channel reaches an agent's stream without
  // its id, so the child drops these by name as well.
  'library.changed',
  'members.changed',
  'attachments.changed',
]);

/**
 * Whether this frame records something that happened without asking the
 * reader for anything.
 *
 * `true` means "do not wake"; every event not named below answers `false`.
 */
export function isBookkeepingEvent(event: string, payload: unknown): boolean {
  if (BOOKKEEPING_EVENTS.has(event)) return true;
  // A thread closed. Nothing was said — `channel-messages.ts` renders a
  // resolve with an empty body for exactly this reason — and a closed thread
  // is the absence of a request rather than one. Unless it closed over an ask
  // nobody answered; see `mayCarryAnOpenAsk`.
  if (event === 'thread.resolved') {
    if (!payload || typeof payload !== 'object') return false;
    return mayCarryAnOpenAsk((payload as { thread?: unknown }).thread) === false;
  }
  // A question asked ON a review item's thread. The `thread.created` beside
  // it carries the words and names the item, so this second frame would be a
  // second turn for one comment. The typed "tell me more" has no thread, and
  // this frame is then the only signal, so it wakes. Not dropped in the
  // server: the board page reads it (`board-presence-model.ts`), and the
  // decision turns on the frame's `threadId` rather than its name.
  if (event === 'decision.info_requested') {
    if (!payload || typeof payload !== 'object') return false;
    const threadId = (payload as { threadId?: unknown }).threadId;
    return typeof threadId === 'string' && threadId !== '';
  }
  return false;
}
