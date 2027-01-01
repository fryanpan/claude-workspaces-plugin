/**
 * The `/api/docs/:id/...` resource block's thread family: creating a
 * thread (`threads` POST, `threads/by_find` POST) and every per-thread
 * mutation (`threads/:threadId/...` — reply, answer, revise, withdraw,
 * resolve, reopen, reanchor, and the anchored-edit trio). Split out of
 * `routes/docs.ts`'s `handleDocResourceRoutes`; see that file's header for
 * why call order across the three families is not load-bearing.
 *
 * The ticket for this split named `threads` POST and `threads/by_find`
 * POST as this family and filed the `threads/:threadId/...` block under
 * the `home` bucket of `doc-resource.ts` — its ~400-line estimate for
 * "home" only adds up if it includes that block, which sits directly below
 * `home` in the source and above `threads` POST. It moved here instead:
 * every route in it is a thread mutation, the same family `threads` POST
 * and `threads/by_find` belong to, and `reviewFromBody` (also moved here)
 * is used by all three route groups and nowhere else.
 */
import {
  type Addressee,
  type Anchor,
  type PageEdit,
  type ReviewPayload,
  type Thread,
  type VoiceNote,
  anchors,
  answerAsksBack,
  answerFromReply,
  checkReviewPayload,
  isReviewPayloadHeld,
  latestThreadedQuestion,
  locateReviewItemRange,
  normalizeReviewType,
  pageEditsText,
  pendingDeclaration,
  readPageEdits,
  readReviewPayload,
  readVoiceNote,
  reviewGapAdvice,
  reviewItemState,
  reviewPayloadMessage,
  summaryHash,
  threadReviewItemId,
  withBlocksGoal,
} from '@claude-workspaces/core';
import { needsCall } from '@claude-workspaces/core/summary-prompt';
import { classifyActor } from '../actor-identity.ts';
import { threadOpenParts } from '../answer-coverage.ts';
import { reviewItemPath, threadReviewItemKey } from '../board-links.ts';
import { claudeKeyAddHint } from '../claude-key-source.ts';
import { BOARD_SOCKET_TOKEN_ID } from '../middleware/board-socket-door.ts';
import { mayTouchFrom, writeViaOf } from '../mockup-frame.ts';
import { isPageDoc, pageThreadLink, planPageThread } from '../page-thread.ts';
import { reviewItemAnsweredEvent } from '../review-items/analytics.ts';
import { PERSON_PROOF_REQUIRED, unprovenPersonAnswer } from '../review-items/answer-proof.ts';
import { refuseOwnerOnlyWrite } from '../share/board-role.ts';
import { MAX_ESTIMATE_MINUTES } from '../slow-comments.ts';
import { isCategoryAuthor } from '../task-owner.ts';
import { taskIdOfBodyDoc } from '../task-row.ts';
import type { OpenerProofKind } from '../thread-opener-proofs.ts';
import { requestIdFrom } from '../thread-request-dedup.ts';
import type {
  ThreadAnswerBody,
  ThreadAuthorBody,
  ThreadByFindBody,
  ThreadCommentBody,
  ThreadCreateAnswer,
  ThreadCreateBody,
  ThreadEditCommentBody,
  ThreadInsertAfterBody,
  ThreadInsertBlocksAfterBody,
  ThreadProgressBody,
  ThreadReviseAnswer,
  ThreadReviseBody,
  ThreadRewriteRegionBody,
  ThreadSummaryBody,
  ThreadWithdrawBody,
} from './doc-threads-contract.ts';
import {
  type DocResourceRouteRequest,
  type DocRoutesContext,
  PLACEMENT_INVALID,
  type ThreadReviewGate,
  parsePlacement,
  parseSuggestionAuthor,
  scopedEditGuard,
  withSyncError,
} from './docs-routes-context.ts';
import { answerAs, sent } from './route-contract.ts';

/**
 * The id of the item a write just raised — the STANDING declaration on the
 * thread, addressed the universal way (`threadReviewItemId`).
 *
 * Returned by every door that can declare one so the round that comes next
 * is a single call: `revise_review_item(workspaceId, reviewItemId)` names the
 * same item, and the agent never has to know that a doc-thread item's
 * identity is derived from three ids. Without it the only way to re-ask was
 * to keep (docId, threadId, commentId) by hand, and the failure of doing that
 * is a SECOND thread about one question — the duplicate-row shape the whole
 * queue exists to remove.
 *
 * `undefined` when nothing on the thread is declaring, which is the ordinary
 * comment and the overwhelming majority.
 */
/**
 * A spoken comment's note from a request body: absent is `undefined`, a
 * readable one pointing at THIS doc's recordings is the note, anything else is
 * `false` and refused. Pinned to the doc so a comment cannot carry somebody
 * else's recording as its own.
 */
function voiceFromBody(raw: unknown, docId: string): VoiceNote | undefined | false {
  if (raw === undefined) return undefined;
  const note = readVoiceNote(raw);
  if (!note || !note.clip.includes(`/docs/${encodeURIComponent(docId)}/voice-feedback/`)) {
    return false;
  }
  return note;
}

/**
 * The text edits a widget send carries: absent is `undefined`, a list every
 * entry of which reads whole is the list, anything else is `false` and
 * refused. All or nothing, because an agent handed some of a reviewer's edits
 * applies a page the reviewer never asked for.
 */
function pageEditsFromBody(raw: unknown): PageEdit[] | undefined | false {
  if (raw === undefined) return undefined;
  const edits = readPageEdits(raw);
  if (!edits || !Array.isArray(raw) || edits.length !== raw.length) return false;
  return edits.every((e) => anchors.validateAnchor(e.anchor).ok) ? edits : false;
}

function declaredItemId(docId: string, thread: Thread | null): string | undefined {
  if (!thread) return undefined;
  const declaring = pendingDeclaration(thread);
  return declaring ? threadReviewItemId(docId, thread.id, declaring.id) : undefined;
}

/** A comment's optional Review Item declaration, checked at the door.
 *
 * Every route that writes a comment calls this, because a payload that gets
 * past one of them is stored in the CRDT and renders on Bryan's Home queue
 * with a headline that does not fit two lines on a phone — which is the
 * defect the whole feature exists to remove, re-created by the feature.
 *
 * **Refuse rather than truncate.** Clipping a long headline is exactly what
 * produced the "titles are random detailed text" rows this replaces, and it
 * teaches the author nothing: the call returns 200, the row looks wrong, and
 * nobody connects the two. A 400 quoting every problem lands in a retrying
 * model's context, where it can be acted on.
 *
 * Returns `undefined` for an absent declaration — an ordinary comment is
 * still an ordinary comment, and the overwhelming majority are.
 *
 * `advice` is the non-refusing half: a payload that filed successfully but
 * left the card thin. It rides back on the 200 rather than being dropped
 * here, because an author who is never told writes the same thin item again.
 *
 * `text` is the comment the declaration arrived on. The checker needs it to
 * see a card whose links stayed behind in the comment — the reader acts from
 * the Home card, and the comment is not on it. */
function reviewFromBody(
  rawIn: unknown,
  text?: string,
): { ok: true; review?: ReviewPayload; advice?: string } | { ok: false; error: string } {
  if (rawIn === undefined || rawIn === null) return { ok: true };
  // The gate's own verdict is NEVER read off a caller's body. `judge` is
  // written by `runReviewGate` and restored from the CRDT by
  // `readReviewPayload`; accepting it here would let any filing clear the
  // gate with one key — `judge: {verdict: "ok"}` — which is a hole the
  // ticket form never had, because its verdict lives on a wrapper the
  // caller cannot address. Dropped silently: a payload carrying it is
  // almost certainly a peer echoing back an item it read, not an attack,
  // and refusing would bounce an otherwise honest ask.
  // `partialAnswers` likewise: only the answer route records one.
  // `assignee` arrives as an id or name and is resolved against the roster
  // by `addressedOpt`; its stored form is never taken off a body.
  const raw =
    typeof rawIn === 'object' &&
    rawIn !== null &&
    ('judge' in rawIn || 'partialAnswers' in rawIn || 'assignee' in rawIn)
      ? (({ judge: _dropped, partialAnswers: _partial, assignee: _resolved, ...rest }) => rest)(
          rawIn as Record<string, unknown>,
        )
      : rawIn;
  // A SECRET ITEM CANNOT BE FILED ON A COMMENT. The shape's whole contract is
  // that its answer goes through `routes/task-secrets.ts` — the one door that
  // never records a value — and that door is addressed by task and item id.
  // A comment-borne item has no such address, so an item filed here would ask
  // the owner for values with only the ordinary answer path to send them
  // down, which records words. Refused rather than quietly downgraded: the
  // asking agent must learn that this is filed on a task or not at all.
  // A GRANT card likewise: its Approve door is addressed by task and item id.
  const filedShape =
    typeof raw === 'object' && raw !== null
      ? normalizeReviewType(
          (raw as Record<string, unknown>).review_type ?? (raw as Record<string, unknown>).shape,
        )
      : undefined;
  if (filedShape === 'secret' || filedShape === 'grant') {
    return {
      ok: false,
      error: `a '${filedShape}' item is filed on a task, not on a comment — use add_review_item`,
    };
  }
  const check = checkReviewPayload(raw, { text });
  if (!check.ok) return { ok: false, error: reviewPayloadMessage(check) };
  const advice = reviewGapAdvice(check.gaps);
  // Stored via the reader so the agent-facing spellings (`review_type`,
  // 'question') land in the stored vocabulary and junk keys never persist.
  const review = readReviewPayload(raw);
  if (!review) return { ok: false, error: reviewPayloadMessage(check) };
  return { ok: true, review, ...(advice ? { advice } : {}) };
}

/**
 * A created thread's answer after `thread`, each field named so a rename in
 * `ThreadCreateAnswer` fails here. An undefined value drops out of the JSON,
 * as the conditional spreads this replaced did, so the bytes are unchanged.
 */
function createdFields(
  advice: unknown,
  handoff: string | null | undefined,
  reviewItemId: string | undefined,
): Pick<ThreadCreateAnswer, 'reviewAdvice' | 'threadUrl' | 'url' | 'reviewItemId'> {
  return {
    reviewAdvice: advice ? advice : undefined,
    threadUrl: handoff ? handoff : undefined,
    url: handoff ? handoff : undefined,
    reviewItemId,
  };
}

/**
 * Thread creation and every per-thread mutation: `threads` POST,
 * `threads/by_find` POST, and the `threads/:threadId/...` family (reply,
 * answer, revise, withdraw, resolve, reopen, reanchor, rewrite_region,
 * insert_after, insert_blocks_after). `undefined` means none matched.
 */
export async function handleDocThreadRoutes(
  ctx: DocRoutesContext,
  rq: DocResourceRouteRequest,
): Promise<Response | undefined> {
  const {
    docStore,
    taskStore,
    taskProjection,
    readyNudger,
    answerCoverage,
    threadRequestDedup,
    threadOpenerProofs,
    summarizer,
    j,
    safeJson,
    resolveWorkspaceForDoc,
    addresseesFor,
    assigneeFor,
    threadUrl,
    judgeThreadReview,
    announceThreadReview,
    recordedThreadHold,
    gateThreadDeclaration,
    heldFields,
    parseRevisedRange,
  } = ctx;
  const { req, docId, rest, visitor, authorFor, refuseCategoryAuthor, roleFor, withTaskChips } = rq;
  // Set only by a mock page's host, on the writes it relays out of the
  // sandboxed frame. Recorded on what each write leaves behind so an agent
  // can tell a comment typed in the board from one a mock page could have sent.
  const via = writeViaOf(req);
  /** The ticket this doc IS the body of, or null when it is an ordinary doc.
   *  A review item on an ordinary doc's thread genuinely has no row, and the
   *  measurement rows leave `taskId` off rather than empty. */
  const rowOfDoc = taskIdOfBodyDoc(docId);
  const viaOpt = via ? { via } : {};
  /**
   * The body's `to` and `mentions`, resolved; a refusal is the 400 to answer
   * with. A review item riding on the comment gets its one assignee here
   * too: the filer's `review.assignee`, else the one person the comment
   * tags, else nobody stored — which reads as the team (`reviewAssignee`).
   */
  const addressedOpt = (
    body: { to?: unknown; mentions?: unknown; review?: unknown } | null | undefined,
    review: ReviewPayload | undefined,
  ): { opt: { addressedTo?: Addressee[] } } | { refusal: Response } => {
    const got = addresseesFor(docId, body?.to, body?.mentions);
    if (!got.ok) return { refusal: j(400, { error: got.error, message: got.message }) };
    if (review) {
      const raw = (body?.review as { assignee?: unknown } | undefined)?.assignee;
      const assigned = assigneeFor(docId, raw);
      if (!assigned.ok) {
        return { refusal: j(400, { error: assigned.error, message: assigned.message }) };
      }
      const people = (got.addressedTo ?? []).filter((a) => a.kind !== 'agent');
      const who = assigned.assignee ?? (people.length === 1 ? people[0] : undefined);
      if (who) {
        review.assignee = {
          id: who.id,
          kind: who.kind === 'team' ? 'team' : 'person',
          name: who.name,
        };
      }
    }
    return { opt: got.addressedTo ? { addressedTo: got.addressedTo } : {} };
  };
  /** The agent token behind this request, for the org relay's proofs: a
   *  real `at2` (an agent a board socket named holds no token), or, for a
   *  caller with no board token and no visitor identity, a verified `at1`
   *  from this machine, on the board the request is on. Null for a
   *  tokenless caller, whose claimed author is never enough. */
  const callerToken = (): {
    kind: OpenerProofKind;
    grant: { agentId: string; boardId: string };
  } | null => {
    const grant = rq.boardAgent?.tokenId === BOARD_SOCKET_TOKEN_ID ? null : rq.boardAgent;
    if (grant) return { kind: 'board-token', grant };
    if (visitor || rq.boardAgent) return null;
    const agentId = ctx.sessionAgentOf(req);
    // The board the path named, which workspace-scope has checked holds
    // the doc; the resolver only for a route that named none.
    const boardId = rq.scope?.workspaceId ?? resolveWorkspaceForDoc(docId);
    return agentId && boardId ? { kind: 'agent-token', grant: { agentId, boardId } } : null;
  };
  /** Record a thread its opener's own token opened. */
  const recordOpener = (thread: Thread | null | undefined): void => {
    const opener = thread?.comments[0];
    const token = opener ? callerToken() : null;
    if (!thread || !opener || !token || opener.author.id !== token.grant.agentId) return;
    threadOpenerProofs.record(docId, thread.id, token.grant, opener.text, token.kind);
  };
  /** Record a reply its author's own token posted: the newest comment of
   *  that author's with these words, which is the one just written. */
  const recordReply = (thread: Thread | null, text: string): void => {
    const token = thread ? callerToken() : null;
    if (!thread || !token) return;
    const posted = thread.comments
      .filter((c) => c.author.id === token.grant.agentId && c.text === text)
      .at(-1);
    if (posted) threadOpenerProofs.recordReply(docId, thread, posted, token.grant, token.kind);
  };
  /** A blocking ask carries the goal it stops (`review-blocks.ts`): its
   *  task's, a goal thread's own, else the asker's if that goal is on this
   *  doc's board. The lead still ranks; this is what it ranks with. */
  const withGoal = <T extends ReturnType<typeof reviewFromBody>>(declared: T): T => {
    if (!declared.ok || !declared.review?.blocks) return declared;
    const asked = declared.review.blocks.goalId;
    const task = rowOfDoc ? taskStore.getTask(rowOfDoc) : undefined;
    const row = task
      ? taskStore.getGoalRow(task.goal)?.id
      : rowOfDoc && taskStore.getGoalRow(rowOfDoc)?.id;
    const own =
      asked &&
      taskStore.getGoalRow(asked)?.workspaceId ===
        (rq.scope?.workspaceId ?? resolveWorkspaceForDoc(docId))
        ? asked
        : undefined;
    return { ...declared, review: withBlocksGoal(declared.review, row ?? own) };
  };

  /**
   * OWNER-ONLY ITEMS, on the doc surface. The flag is the ask's, not the
   * surface's: `add_review_item` files one on a ticket and `create_thread`
   * files the same ask on a doc thread, and both end up as an ask whose
   * answer the owner's own machine acts on. So the same rule and the same
   * function as the task family (`refuseOwnerOnlyWrite`), reading the payload
   * off the comment the write names.
   *
   * The board: this path's scope when it had one, else the board the doc is
   * filed on. A doc reachable through no board at all leaves the empty
   * string, which refuses a share visitor and admits the operator — see
   * `refuseOwnerOnlyWrite`, and `boardRoleOf` for why that is not a hole.
   */
  /**
   * The board a measurement row is written against.
   *
   * THE BOARD THE REQUEST NAMED, when it named one — not the one
   * `resolveWorkspaceForDoc` picks. A doc can be held by two boards, and the
   * viewed row was written against whichever board the reader was standing on
   * when the ask came on screen; attributing the answer to a different one
   * would put the pair in two logs and make the subtraction impossible. The
   * resolution is the fallback for a doc route reached outside a board scope,
   * where nothing else names a board.
   */
  const measurementBoard = (): string | null =>
    rq.scope?.workspaceId ?? resolveWorkspaceForDoc(docId);

  const ownerOnlyDenial = (threadId: string, commentId: string): Response | null => {
    const comment = docStore.getThread(docId, threadId)?.comments.find((c) => c.id === commentId);
    // A mock's frame may post on its own doc's threads, but not on an
    // owner-only ask there (`refuseOwnerOnlyWrite`).
    return refuseOwnerOnlyWrite(
      comment?.review,
      rq.scope?.workspaceId ?? resolveWorkspaceForDoc(docId) ?? '',
      rq.requireOwner,
      via,
    );
  };
  const threadIdMatch = rest.match(/^threads\/([^/]+)(\/.*)?$/);
  if (threadIdMatch) {
    const threadId = decodeURIComponent(threadIdMatch[1] ?? '');
    const threadRest = threadIdMatch[2] ?? '';
    if (threadRest === '' && req.method === 'GET') {
      const t = docStore.getThread(docId, threadId);
      return t
        ? j(200, { thread: withTaskChips(docId, t) })
        : j(404, { error: 'thread not found' });
    }
    if (threadRest === '/comments' && req.method === 'POST') {
      const body = sent<ThreadCommentBody>(await safeJson(req));
      const user = authorFor(body?.author);
      const text = body?.text as string | undefined;
      if (!user || !text) return j(400, { error: 'author + text required' });
      const requestId = requestIdFrom(body?.requestId);
      if (requestId === false) return j(400, { error: 'requestId is too long' });
      if (isCategoryAuthor(user)) return refuseCategoryAuthor();
      const declared = withGoal(reviewFromBody(body?.review, text));
      if (!declared.ok) return j(400, { error: declared.error });
      const addressed = addressedOpt(body, declared.review);
      if ('refusal' in addressed) return addressed.refusal;
      // Who said what, on which thread: a repeat is the same reply only when
      // all of it matches, so an id is no way to read another person's result.
      const identityKey = JSON.stringify({
        replyTo: threadId,
        authorId: user.id,
        review: declared.review ?? null,
        to: addressed.opt.addressedTo?.map((a) => a.id) ?? null,
      });
      // A repeat folds nothing: the first send may have answered the ask.
      const repeat = threadRequestDedup.lookup(docId, requestId, text, identityKey) !== undefined;
      // A person's plain reply IS the answer to the ask it lands on.
      //
      // Three surfaces render an Answer composer and post at
      // `/answer`; every other door a reply comes through — a task
      // panel's discussion composer, the widget, MCP `post_reply`, an
      // older bundle — arrives here. Measured across this project's
      // stored docs, that gap left 12 declarations unanswered with a
      // person's reply sitting under each one, which is what made the
      // queue read as ignored while the reader had in fact answered.
      //
      // `pendingDeclaration` and `answerFromReply` are core's, shared
      // with the queue and the doc panel, so what counts as pending
      // and what counts as an answer are decided in one place. A
      // reply that DECLARES its own ask is skipped: that is a new
      // question, not an answer to the old one.
      const priorThread = declared.review || repeat ? null : docStore.getThread(docId, threadId);
      const pending = priorThread ? pendingDeclaration(priorThread) : null;
      // A reply from a person this request did not prove posts as the
      // comment it is and answers nothing (`review-items/answer-proof.ts`).
      const folded =
        pending?.review &&
        classifyActor(user) === 'person' &&
        !unprovenPersonAnswer(user, rq.answerProof) &&
        // A held author's reply is held, so it answers nothing until released.
        !docStore.docThreads.holdsAuthor(docId, user)
          ? answerFromReply(pending.review, text)
          : null;
      if (pending && folded) {
        // A plain reply that FOLDS INTO AN ANSWER is an answer, and an
        // owner-only ask takes the same gate here as at `/answer`. Refused
        // before the write, so the reply does not land either: a Regular
        // User's words on this thread would otherwise read as the answer the
        // owner's machine acts on.
        const denied = ownerOnlyDenial(threadId, pending.id);
        if (denied) return denied;
      }
      let replyGate: ThreadReviewGate | undefined;
      // The write and everything it sets off, once for however many sends of
      // this reply arrive.
      const write = async (): Promise<Thread | null> => {
        let t: Thread | null = null;
        if (pending && folded) {
          // An item asking several things, answered on some: recorded as a
          // partial answer, and the item stays open — see `threadOpenParts`.
          const foldedOpen = await threadOpenParts(
            answerCoverage,
            docStore,
            { docId, threadId, commentId: pending.id },
            text,
            folded.optionId,
          );
          // The whole answer path, exactly as the explicit route uses
          // it — the stamps, the displaced-answer history, the reply,
          // the events. A second writer here is how the two spellings
          // of "answered" would drift.
          const res = await docStore.answerReviewItem(
            docId,
            threadId,
            pending.id,
            user,
            text,
            folded.optionId,
            // Conditional on the item STILL being pending, re-checked
            // inside the same synchronous stretch as the stamp. The read
            // above is a claim about a moment already past; an
            // unconditional write here would let a reply folded on that
            // stale claim displace an answer somebody had meanwhile
            // given, and displace it into history where nobody looks.
            {
              generate: !visitor,
              onlyIfUnanswered: true,
              ...viaOpt,
              ...(foldedOpen.length > 0 ? { openParts: foldedOpen } : {}),
            },
          );
          if (res.ok) {
            t = res.thread;
            // Same nudge the explicit answer fires: an answer on a
            // COMMENT moves no task row, so `decision.answered` never
            // fires for it and the lead would otherwise not hear that
            // the thing it was blocked on came back.
            const foldedHome = resolveWorkspaceForDoc(docId);
            if (foldedHome) {
              readyNudger.reviewAnswered({
                workspaceId: foldedHome,
                actorId: user.id,
                ...(foldedOpen.length > 0 ? { openParts: foldedOpen } : {}),
              });
              // MEASUREMENT: the ids-only twin of the `viewed` row this reader's
              // browser wrote when the item came on screen. Emitted here for
              // the same reason the nudge above is — an answer on a comment
              // moves no task row, so nothing else in the server records that
              // this item was answered at all.
              const foldedBoard = measurementBoard() ?? foldedHome;
              taskStore.emit(
                reviewItemAnsweredEvent({
                  workspaceId: foldedBoard,
                  reviewItemId: threadReviewItemId(docId, threadId, pending.id),
                  ...(rowOfDoc !== null ? { taskId: rowOfDoc } : {}),
                  actorId: user.id,
                  isOwner: roleFor(foldedBoard) === 'owner',
                  ts: Date.now(),
                }),
              );
            }
          }
          // A refusal here is the loser of that race, never a reason to
          // drop the words: fall through and post the reply as the
          // ordinary comment it always was.
        }
        if (!t) {
          t = await docStore.postComment(docId, threadId, user, text, undefined, {
            // A share visitor must not be able to spend the API key.
            generate: !visitor,
            ...viaOpt,
            ...addressed.opt,
            ...(declared.review ? { review: declared.review } : {}),
          });
          recordReply(t, text);
        }
        // The quality gate, on the same terms the ticket form gets: the
        // reply that DECLARES an ask is judged before anything says the
        // reader can see it. This is the path `.claude/rules` tells the
        // whole fleet to file asks on, so leaving it ungated meant the
        // gate covered the road nobody drives.
        if (t && declared.review) {
          replyGate = await gateThreadDeclaration(docId, t, declared.review, user);
        }
        return t;
      };
      const { value: t } = await threadRequestDedup.dedupe(
        docId,
        requestId,
        text,
        identityKey,
        write,
      );
      const handoff = threadUrl(docId, Boolean(visitor));
      const replied = t ? (docStore.getThread(docId, t.id) ?? t) : null;
      return replied
        ? j(200, {
            thread: replied,
            ...(declared.advice ? { reviewAdvice: declared.advice } : {}),
            ...(handoff ? { threadUrl: handoff, url: handoff } : {}),
            ...(declaredItemId(docId, replied) !== undefined
              ? { reviewItemId: declaredItemId(docId, replied) }
              : {}),
            // A repeat never ran the gate: its hold is read off the stored reply.
            ...heldFields(replyGate ?? recordedThreadHold(docId, replied, declared.review)),
          })
        : j(404, { error: 'thread not found' });
    }
    // Answering a Review Item. Deliberately a thin wrapper over the
    // reply above rather than a second write path: `text` is always
    // the verbatim answer, and `optionId` only records which offered
    // option those words came from. A person who types their own
    // answer sends no id and is not answering any less.
    if (threadRest === '/answer' && req.method === 'POST') {
      const body = sent<ThreadAnswerBody>(await safeJson(req));
      const user = authorFor(body?.author);
      const text = body?.text as string | undefined;
      const commentId = body?.commentId as string | undefined;
      if (!user || !text || !commentId) {
        return j(400, { error: 'author + text + commentId required' });
      }
      if (unprovenPersonAnswer(user, rq.answerProof)) return j(403, PERSON_PROOF_REQUIRED);
      // Before the ask-back conversion below, for the reason the task route
      // gives: the conversion is itself a write on the ask.
      {
        const denied = ownerOnlyDenial(threadId, commentId);
        if (denied) return denied;
      }
      // A person's question is not the answer, here either — same
      // conversion as the task review-item route. It posts as an
      // ordinary reply on the declaring thread: no answer stamp, so
      // the item stays open, and the owner hears the question the way
      // it hears every comment. `answerFromReply` refuses the same
      // reading on the plain-comment door, so the two doors agree. A
      // tapped option answers whatever its label reads.
      if (
        typeof body?.optionId !== 'string' &&
        classifyActor(user) === 'person' &&
        answerAsksBack(text)
      ) {
        const asked = await docStore.postComment(docId, threadId, user, text, undefined, {
          generate: !visitor,
          ...viaOpt,
        });
        if (!asked) return j(404, { error: 'thread not found' });
        return j(200, { asked: true, thread: docStore.getThread(docId, asked.id) ?? asked });
      }
      const optionId = typeof body?.optionId === 'string' ? body.optionId : undefined;
      // Answered on some of its questions, not all: recorded as a partial
      // answer, and the item stays on the reader's queue naming what is left.
      const openParts = await threadOpenParts(
        answerCoverage,
        docStore,
        { docId, threadId, commentId },
        text,
        optionId,
      );
      const res = await docStore.answerReviewItem(
        docId,
        threadId,
        commentId,
        user,
        text,
        optionId,
        {
          generate: !visitor,
          ...viaOpt,
          ...(openParts.length > 0 ? { openParts } : {}),
        },
      );
      if (!res.ok) {
        return j(res.error === 'no-doc' ? 404 : 400, { error: res.error });
      }
      // A review item on a COMMENT is the same ask as one on a
      // ticket, and its answer is the same thing to act on — but it
      // moves no task row, so `decision.answered` never fires for it
      // and the store-event bridge cannot see it. Wired here, at the
      // one route that records such an answer.
      const answerHome = resolveWorkspaceForDoc(docId);
      if (answerHome) {
        readyNudger.reviewAnswered({
          workspaceId: answerHome,
          actorId: user.id,
          ...(openParts.length > 0 ? { openParts } : {}),
        });
        // MEASUREMENT, for the same reason and in the same place as the nudge
        // — but against the board the request named. See `measurementBoard`.
        const answerBoard = measurementBoard() ?? answerHome;
        taskStore.emit(
          reviewItemAnsweredEvent({
            workspaceId: answerBoard,
            reviewItemId: threadReviewItemId(docId, threadId, commentId),
            ...(rowOfDoc !== null ? { taskId: rowOfDoc } : {}),
            actorId: user.id,
            isOwner: roleFor(answerBoard) === 'owner',
            ts: Date.now(),
          }),
        );
      }
      return j(200, { thread: res.thread, ...(openParts.length > 0 ? { openParts } : {}) });
    }
    // Replacing the WORDS of a posted comment — the other verb that
    // did not exist. `/revise` corrects an ASK; this corrects what a
    // comment says, and it is the only route that touches `text`.
    //
    // Addressed by commentId like `/answer` and `/revise` above, and
    // open to any author for the reason `editCommentText` gives: the
    // sweep it exists for repairs links other people wrote. The old
    // words are kept on the comment's edit trail, so this destroys
    // nothing — see `setCommentText`.
    if (threadRest === '/edit-comment' && req.method === 'POST') {
      const body = sent<ThreadEditCommentBody>(await safeJson(req));
      const user = authorFor(body?.author);
      const commentId = body?.commentId as string | undefined;
      const text = body?.text;
      if (!user || !commentId) return j(400, { error: 'author + commentId required' });
      if (isCategoryAuthor(user)) return refuseCategoryAuthor();
      if (typeof text !== 'string' || text.trim() === '') {
        return j(400, {
          error: 'text required',
          message: 'an edit replaces the words; use withdraw or resolve to retire a comment',
        });
      }
      const voice = voiceFromBody(body?.voice, docId);
      if (voice === false) return j(400, { error: 'voice must be { clip, raw } for this doc' });
      const editing = docStore.getThread(docId, threadId)?.comments.find((c) => c.id === commentId);
      if (!mayTouchFrom(via, editing)) return j(403, { error: 'mock_frame_edit_refused' });
      // A held author may correct held words only: new words on a posted
      // comment would reach agents with no editor having released them.
      if (editing && docStore.docThreads.holdsAuthor(docId, user)) {
        return j(403, { error: 'held_author', message: 'your comments wait for an editor' });
      }
      const res = docStore.docThreads.editCommentText(docId, threadId, commentId, text, {
        actor: user,
        ...(voice ? { voice } : {}),
        ...(typeof body?.reason === 'string' ? { reason: body.reason } : {}),
      });
      if (!res.ok) {
        return j(res.error === 'no-doc' || res.error === 'not-found' ? 404 : 409, {
          error: res.error,
          ...(res.error === 'unchanged'
            ? { message: 'the comment already says exactly this' }
            : {}),
        });
      }
      return j(200, { thread: res.thread });
    }
    // Correcting a review item raised on a doc thread — the verb
    // that did not exist, and whose absence forced an agent that
    // found its own advice wrong to file a SECOND item, leaving the
    // reader two rows about one question with the older, wronger one
    // still reading as live.
    //
    // Addressed by commentId, like /answer directly above: that is
    // the identity `review-queue.ts` already keys a doc-thread row on
    // and the one `setCommentReview` already mutates by. Nothing was
    // minted for this route.
    if (threadRest === '/revise' && req.method === 'POST') {
      const body = sent<ThreadReviseBody>(await safeJson(req));
      const user = authorFor(body?.author);
      const commentId = body?.commentId as string | undefined;
      if (!user || !commentId) return j(400, { error: 'author + commentId required' });
      if (isCategoryAuthor(user)) return refuseCategoryAuthor();
      {
        const denied = ownerOnlyDenial(threadId, commentId);
        if (denied) return denied;
      }
      const parsed = parseRevisedRange(body?.revisedRange);
      if (!parsed.ok) return j(400, { error: parsed.error });
      // The filer's answer to a hold that asked for a specific their source
      // does not carry — the same field the ticket form takes, refused the
      // same way, so one surface cannot quietly ignore it.
      const lessSpecific = body?.lessSpecific;
      if (
        lessSpecific !== undefined &&
        (typeof lessSpecific !== 'string' || lessSpecific.trim() === '')
      ) {
        return j(400, { error: 'lessSpecific must be a non-empty string' });
      }
      const res = docStore.docThreads.reviseCommentReview(
        docId,
        threadId,
        commentId,
        {
          ...(body?.headline !== undefined ? { headline: body.headline } : {}),
          ...(body?.detail !== undefined ? { detail: body.detail } : {}),
          ...(body?.options !== undefined ? { options: body.options } : {}),
          ...(body?.excerpt !== undefined ? { excerpt: body.excerpt } : {}),
        },
        {
          actor: user,
          ...(parsed.range ? { revisedRange: parsed.range } : {}),
        },
      );
      if (!res.ok) {
        return j(res.error === 'no-doc' || res.error === 'not-a-review-item' ? 404 : 400, {
          error: res.error,
          ...(res.message !== undefined ? { message: res.message } : {}),
        });
      }
      // Re-judged on every revision, exactly as the ticket form is:
      // the verdict was about the old words. Without this a hold on
      // this surface would be a dead end — the filer's one remedy
      // would leave the item held for words the judge never read.
      const gate = await judgeThreadReview(docId, threadId, commentId, res.review, user, {
        ...(lessSpecific !== undefined ? { lessSpecific } : {}),
        // The hold rides back in this reply's `heldFields`.
        heldInReply: true,
      });
      // Watchers hear a revision the same way they hear the original
      // ask: the item changed, and anyone holding the old words is
      // holding words the reader can no longer see. Not while it is
      // held, though — a held item is on nobody's queue, so nothing
      // may buzz a phone claiming it is.
      if (!gate.held) announceThreadReview(docId, threadId, gate.review, user);
      // The item's own link (`reviewItemPath`), on the base the doc's link
      // was built on, so `revise_review_item` hands back the same kind of
      // link on either surface.
      const docLink = threadUrl(docId, Boolean(visitor));
      const itemBoard = rq.scope?.workspaceId ?? resolveWorkspaceForDoc(docId);
      const itemKey = threadReviewItemKey(docId, threadId);
      const url =
        docLink && itemBoard
          ? new URL(reviewItemPath(itemBoard, itemKey), docLink).href
          : undefined;
      return j(
        200,
        answerAs<ThreadReviseAnswer>({
          thread: docStore.getThread(docId, threadId) ?? res.thread,
          review: gate.review,
          // Named, not spread, so a field renamed in the answer type fails
          // here; JSON drops an undefined one, as the spread did.
          url,
          ...heldFields(gate),
        }),
      );
    }
    // Taking the ASK back — the asker's exit, as opposed to /answer
    // (the reader's) and /revise (a correction that keeps asking).
    //
    // Scoped to one comment on purpose. `/resolve` retires the whole
    // thread, so an agent that had filed a correction as a second
    // item on a shared thread could only clean up by taking its live
    // ask down alongside the stale one. This leaves the thread open
    // and its siblings answerable.
    //
    // Agents only. A withdrawal is a statement about what its author
    // meant to ask, and a share visitor is a reader — the person a
    // review item is FOR — so the door they get is /answer. A board
    // agent token also arrives as a visitor; the door has already held it
    // to its own board, and it is an agent, so it passes.
    if ((threadRest === '/withdraw' || threadRest === '/withdraw/undo') && req.method === 'POST') {
      if (visitor && !rq.boardAgent) return j(403, { error: 'not available to share visitors' });
      const body = sent<ThreadWithdrawBody>(await safeJson(req));
      const user = authorFor(body?.author);
      const commentId = body?.commentId as string | undefined;
      if (!user || !commentId) return j(400, { error: 'author + commentId required' });
      if (isCategoryAuthor(user)) return refuseCategoryAuthor();
      // A board agent takes back only its own ask; the local agents keep
      // the wider cleanup `withdrawCommentReview` describes.
      if (rq.boardAgent) {
        const asked = docStore.getThread(docId, threadId)?.comments.find((c) => c.id === commentId);
        if (asked && asked.author.id !== rq.boardAgent.agentId) {
          return j(403, {
            error: 'not_your_ask',
            message: 'A board agent withdraws only its own asks.',
          });
        }
      }
      const reason = body?.reason;
      if (reason !== undefined && typeof reason !== 'string') {
        return j(400, { error: 'reason must be a string' });
      }
      const res = docStore.docThreads.withdrawCommentReview(docId, threadId, commentId, {
        actor: user,
        ...(reason !== undefined ? { reason } : {}),
        ...(threadRest === '/withdraw/undo' ? { undo: true } : {}),
      });
      if (!res.ok) {
        return j(res.error === 'no-doc' || res.error === 'not-a-review-item' ? 404 : 400, {
          error: res.error,
          ...(res.message !== undefined ? { message: res.message } : {}),
        });
      }
      // Announced on the way BACK only. `announceThreadReview` sends
      // the reader a push whose title is the item's headline — "here
      // is something to review" — so announcing a withdrawal would
      // buzz their phone with the exact ask that was just taken off
      // their queue. Reinstating does put an ask in front of them
      // again, and that is worth telling them about.
      // …unless the gate is still holding it. Reinstating restores an
      // item's standing, not its verdict: the words never changed, so
      // the hold placed on them stands and the queue still omits it.
      if (threadRest === '/withdraw/undo' && !isReviewPayloadHeld(res.review)) {
        announceThreadReview(docId, threadId, res.review, user);
      }
      return j(200, { thread: res.thread, review: res.review });
    }
    // Taking an answer back. The stamps move into the declaration's
    // `answerHistory` (soft delete — the words are user content) and
    // the reply comment stays in the thread. Un-stamping is what
    // re-offers the item on every surface: each queue derives
    // "waiting on you" from the stamps, so there is no second state
    // to sync. Same visitor gating as /answer — a share visitor's
    // click must not spend the API key.
    if (threadRest === '/answer/undo' && req.method === 'POST') {
      const body = await safeJson(req);
      const user = authorFor(body?.author);
      const commentId = body?.commentId as string | undefined;
      if (!user || !commentId) return j(400, { error: 'author + commentId required' });
      if (unprovenPersonAnswer(user, rq.answerProof)) return j(403, PERSON_PROOF_REQUIRED);
      {
        const denied = ownerOnlyDenial(threadId, commentId);
        if (denied) return denied;
      }
      const res = docStore.docThreads.undoReviewItemAnswer(docId, threadId, commentId, user, {
        generate: !visitor,
      });
      if (!res.ok) {
        return j(res.error === 'no-doc' ? 404 : 400, { error: res.error });
      }
      return j(200, { thread: res.thread });
    }
    if (threadRest === '/summary' && req.method === 'POST') {
      // On-demand generation. The scheduled path is debounced and
      // fire-and-forget; this one blocks and reports what happened,
      // because an agent asked for it and is waiting.
      if (visitor && !rq.boardAgent) return j(403, { error: 'not available to share visitors' });
      const force = sent<ThreadSummaryBody>(await safeJson(req))?.force === true;
      // A board agent may ask for a missing summary, not pay for a redo.
      if (force && rq.boardAgent) {
        return j(403, {
          error: 'force_not_available',
          message: 'force is for this machine’s agents.',
        });
      }
      const t = docStore.getThread(docId, threadId);
      if (!t) return j(404, { error: 'thread not found' });
      if (!summarizer?.enabled) {
        return j(503, {
          error: 'summaries disabled',
          detail: `set CW_SUMMARIES=1 and add a key: ${claudeKeyAddHint(process.env)}`,
        });
      }
      // Already summarized as it stands: answer with what is stored
      // rather than paying to regenerate the same two lines. The
      // scheduled path and the backfill both ask this question through
      // `needsCall`; an agent that polls this route was the one caller
      // that could bill on every retry. `force` is the deliberate
      // "that line is wrong, do it again" escape hatch.
      if (!force && !needsCall(t, t.summary)) {
        return j(200, { thread: t, summary: t.summary, cached: true });
      }
      const summary = await summarizer.generate(t);
      if (!summary) return j(503, { error: 'generation failed' });
      // Re-read before storing, exactly as the scheduled path does.
      // A reply that landed during the call moves `summaryHash`, so
      // storing this one would (a) report success for a summary
      // `threadLines` will ignore forever, and (b) overwrite a valid
      // summary the scheduled path may have just landed for the NEW
      // state — leaving nothing scheduled to repair it.
      const now = docStore.getThread(docId, threadId);
      if (!now) return j(404, { error: 'thread not found' });
      if (summaryHash(now) !== summary.hash) {
        return j(409, { error: 'thread changed during generation' });
      }
      const updated = docStore.activity.applyThreadSummary(docId, threadId, summary);
      return updated ? j(200, { thread: updated, summary }) : j(404, { error: 'thread not found' });
    }
    if (threadRest === '/resolve' && req.method === 'POST') {
      const body = sent<ThreadAuthorBody>(await safeJson(req));
      const author = authorFor(body?.author);
      if (isCategoryAuthor(author)) return refuseCategoryAuthor();
      // Resolve is a thread change, so it schedules a summary — and a
      // visitor must not be able to spend the API key by clicking it.
      const t = docStore.docThreads.resolve(docId, threadId, author, {
        generate: !visitor,
        ...viaOpt,
      });
      return t ? j(200, { thread: t }) : j(404, { error: 'thread not found' });
    }
    if (threadRest === '/progress' && req.method === 'POST') {
      // An agent's mark on a person's comment (`thread-progress.ts`). Not a
      // share visitor's to set: the mark speaks for whoever is doing the work.
      // A board agent token is an agent held to its own board, so it may.
      if (visitor && !rq.boardAgent) return j(403, { error: 'not available to share visitors' });
      const body = sent<ThreadProgressBody>(await safeJson(req));
      const state = body?.state;
      if (state !== 'working' && state !== 'done' && state !== 'open') {
        return j(400, { error: "state must be 'working', 'done' or 'open'" });
      }
      // With 'working' only: how long the agent expects the work to take
      // (`slow-comments.ts` judges the thread against it).
      const rawEstimate: unknown = body?.estimateMinutes;
      const estimate =
        typeof rawEstimate === 'number' &&
        state === 'working' &&
        Number.isInteger(rawEstimate) &&
        rawEstimate >= 1 &&
        rawEstimate <= MAX_ESTIMATE_MINUTES
          ? rawEstimate
          : undefined;
      if (rawEstimate !== undefined && estimate === undefined) {
        return j(400, {
          error: `estimateMinutes goes with 'working' and is a whole number from 1 to ${MAX_ESTIMATE_MINUTES}`,
        });
      }
      const author = authorFor(body?.author);
      if (!author) return j(400, { error: 'author required' });
      if (isCategoryAuthor(author)) return refuseCategoryAuthor();
      const t = docStore.docThreads.setProgress(docId, threadId, state, author);
      if (t === 'not-found') return j(404, { error: 'thread not found' });
      if (t === 'resolved') return j(409, { error: 'thread is resolved; reopen it first' });
      ctx.onThreadProgress(threadId, state, author, estimate);
      return j(200, { thread: t });
    }
    if (threadRest === '/reopen' && req.method === 'POST') {
      const body = sent<ThreadAuthorBody>(await safeJson(req));
      const author = authorFor(body?.author);
      if (isCategoryAuthor(author)) return refuseCategoryAuthor();
      const t = docStore.docThreads.reopen(docId, threadId, author, {
        generate: !visitor,
        ...viaOpt,
      });
      return t ? j(200, { thread: t }) : j(404, { error: 'thread not found' });
    }
    if (threadRest === '/reanchor' && req.method === 'POST') {
      const body = await safeJson(req);
      const anchor = body?.anchor as Anchor | undefined;
      if (!anchor) return j(400, { error: 'anchor required' });
      // Same gate as thread creation: this route can plant a
      // malformed anchor on an EXISTING thread just as easily.
      const reanchorCheck = anchors.validateAnchor(anchor);
      if (!reanchorCheck.ok) return j(400, { error: reanchorCheck.error });
      if (!mayTouchFrom(via, docStore.getThread(docId, threadId)?.comments[0])) {
        return j(403, { error: 'mock_frame_edit_refused' });
      }
      // `refresh`: a page reporting what the thread's element says now, so
      // the next round of a rewritten mock is matched against those words.
      // Only the element's description moves, beside the first anchor kept
      // (`core/anchor/refresh.ts`). The owner's pages are enough to keep
      // anchors current, so a share visitor's page is not asked.
      if (body?.refresh === true) {
        if (visitor) {
          const refused = rq.requireOwner(measurementBoard() ?? '');
          if (refused) return refused;
        }
        if (anchor.kind !== 'element') return j(400, { error: 'refresh takes an element anchor' });
        const r = docStore.docThreads.refreshAnchor(docId, threadId, anchor);
        if (!r.ok) return j(r.reason === 'not-found' ? 404 : 409, { error: r.reason });
        return j(200, { thread: r.thread, changed: r.changed });
      }
      const t = docStore.docThreads.reanchor(docId, threadId, anchor);
      return t ? j(200, { thread: t }) : j(404, { error: 'thread not found' });
    }
    if (threadRest === '/rewrite_region' && req.method === 'POST') {
      const body = sent<ThreadRewriteRegionBody>(await safeJson(req));
      const replacement = String(body?.replacement ?? '');
      const parseInlineMarks = body?.parseInlineMarks === true;
      if (body?.suggest === true) {
        const author = parseSuggestionAuthor(visitor ? { author: authorFor(body?.author) } : body);
        if (!author) return j(400, { error: 'author required when suggest is true' });
        const res = docStore.docSuggests.createSuggestionForThread(docId, threadId, {
          replacement,
          // The direct branch above reads an omitted field as false; a
          // proposal reads it as "core decides", which is parsed.
          parseInlineMarks:
            typeof body?.parseInlineMarks === 'boolean' ? body.parseInlineMarks : undefined,
          author,
        });
        return res.ok ? j(200, res) : j(409, res);
      }
      const res = docStore.docEdits.guardScopedEdit(docId, scopedEditGuard(body, authorFor), () =>
        docStore.docEdits.rewriteThreadRegion(docId, threadId, replacement, { parseInlineMarks }),
      );
      return res.ok ? j(200, withSyncError(docStore, docId, res, rq)) : j(409, res);
    }
    if (threadRest === '/insert_after' && req.method === 'POST') {
      const body = sent<ThreadInsertAfterBody>(await safeJson(req));
      const text = body?.text;
      // A body with no text used to insert nothing and answer ok — a peer's
      // paragraph vanished twice that way. Name the field, and its sibling.
      if (typeof text !== 'string' || text.length === 0) {
        return j(400, {
          error:
            'text required — a non-empty string. A new block goes to insert_blocks_after (its field is markdown).',
        });
      }
      const res = docStore.docEdits.guardScopedEdit(docId, scopedEditGuard(body, authorFor), () =>
        docStore.docEdits.insertAfterThread(docId, threadId, text),
      );
      return res.ok ? j(200, withSyncError(docStore, docId, res, rq)) : j(409, res);
    }
    if (threadRest === '/insert_blocks_after' && req.method === 'POST') {
      const body = sent<ThreadInsertBlocksAfterBody>(await safeJson(req));
      const markdown = String(body?.markdown ?? '');
      const placement = parsePlacement(body?.placement);
      if (placement === PLACEMENT_INVALID) {
        return j(400, { error: "placement must be 'after-block' or 'top-level'" });
      }
      const res = docStore.docEdits.guardScopedEdit(docId, scopedEditGuard(body, authorFor), () =>
        docStore.docEdits.insertBlocksAfterThread(docId, threadId, markdown, { placement }),
      );
      return res.ok ? j(200, withSyncError(docStore, docId, res, rq)) : j(409, res);
    }
  }
  if (rest === 'threads' && req.method === 'POST') {
    const body = sent<ThreadCreateBody>(await safeJson(req));
    const user = authorFor(body?.author);
    const pageEdits = pageEditsFromBody(body?.pageEdits);
    if (pageEdits === false) {
      return j(400, {
        error: 'pageEdits must be 1-50 of { anchor (element), selector, before, after }',
      });
    }
    // A send's words are written here from its edits, so every surface that
    // shows the thread says what the structure says.
    const text = pageEdits ? pageEditsText(pageEdits) : (body?.text as string | undefined);
    let anchor = body?.anchor as Anchor | undefined;
    if (!user || !text || !anchor) {
      return j(400, { error: 'author + text + anchor required' });
    }
    if (isCategoryAuthor(user)) return refuseCategoryAuthor();
    // Validate BEFORE the write. An anchor whose startRel/endRel
    // don't decode is accepted silently by the CRDT and then kills
    // the re-anchor sweep from inside a Yjs observer, i.e. on
    // whatever request happens to be in flight minutes later. The
    // caller that wrote it has to be the one that hears about it.
    const anchorCheck = anchors.validateAnchor(anchor);
    if (!anchorCheck.ok) return j(400, { error: anchorCheck.error });
    // Computed early (not just before the write, where it used to
    // live) so both the dedup escape hatch below and the normal
    // return can build the SAME response shape — a retry must get
    // its reviewAdvice back too, not just its thread.
    const requestId = requestIdFrom(body?.requestId);
    if (requestId === false) return j(400, { error: 'requestId is too long' });
    const voice = voiceFromBody(body?.voice, docId);
    if (voice === false) return j(400, { error: 'voice must be { clip, raw } for this doc' });
    const declared = withGoal(reviewFromBody(body?.review, text));
    if (!declared.ok) return j(400, { error: declared.error });
    const addressed = addressedOpt(body, declared.review);
    if ('refusal' in addressed) return addressed.refusal;
    // Identity for the dedup below — computed from the RAW anchor
    // (so a duplicate call matches regardless of how the
    // review-item branch below rewrites `anchor` for the eventual
    // write), the declared review, AND the author. Codex review
    // caught both gaps in turn: anchor alone let a requestId reuse
    // with a CORRECTED review payload silently return the stale
    // thread, and anchor+review alone let two DIFFERENT people who
    // (client-controlled, not globally unique) happened to mint the
    // same requestId collide — the second author's comment would
    // come back attributed to the first.
    const identityKey = JSON.stringify({
      anchor,
      review: declared.review ?? null,
      authorId: user.id,
      to: addressed.opt.addressedTo?.map((a) => a.id) ?? null,
    });
    // A retry of an already-handled request has to be caught HERE,
    // before the review-item validation below: that block refuses a
    // second ask while the item is `waiting`, a state the FIRST
    // request's own side effect sets — so a retry would otherwise
    // never reach the dedupe() call at the bottom and would get a
    // stale-state 409 instead of the thread it already made.
    const priorThreadCreate = threadRequestDedup.lookup(docId, requestId, text, identityKey);
    if (priorThreadCreate) {
      const t = await priorThreadCreate;
      const handoff = threadUrl(docId, Boolean(visitor));
      // Re-read, because the FIRST request's judge wrote to the
      // comment after the thread this promise resolved to was built.
      // A retry told nothing about the hold would treat its filing as
      // accepted and wait on a reader who cannot see the item (codex
      // review) — so the verdict is read back off the stored payload.
      const settledPrior = t ? (docStore.getThread(docId, t.id) ?? t) : null;
      return t && settledPrior
        ? j(
            200,
            answerAs<ThreadCreateAnswer>({
              thread: settledPrior,
              ...createdFields(declared.advice, handoff, declaredItemId(docId, settledPrior)),
              ...heldFields(recordedThreadHold(docId, settledPrior, declared.review)),
            }),
          )
        : j(500, { error: 'could not create thread' });
    }
    // A thread on a PHRASE of a review item — the doc-style question
    // asked back at an ask. The anchor names an item this task must
    // carry, and its offsets must spell its snippet in the item's
    // current detail (or be absent, in which case the phrase is
    // located here). The write below is two writes: the thread, and
    // the question recorded on the item — which is what takes the
    // item off the reader's queue while the owner revises it.
    let itemAsk:
      | {
          taskId: string;
          reviewItemId: string;
          range: ReturnType<typeof locateReviewItemRange>;
        }
      | undefined;
    if (anchor.kind === 'review-item') {
      if (!docId.startsWith('task:')) {
        return j(400, {
          error: 'a review-item anchor belongs on a task doc (task:<taskId>)',
        });
      }
      const taskId = docId.slice('task:'.length);
      if (!taskStore.getTask(taskId)) return j(404, { error: 'task not found' });
      // The derived `r-legacy` row is admitted like any other — it
      // used to be refused here ("anchor a text-range there
      // instead"), which left a `needs: 'decision'` ticket's card
      // with no way to ask: an identical-looking card whose only
      // exit was Skip. `listReviewItems` derives the row, the
      // question is recorded on the task WITH its thread
      // (`requestMoreInfoOnReview` → `requestMoreInfo`), and the
      // decision leaves the reader's queue by the same derivation a
      // stored item does. Its `detail` is the task body, so a phrase
      // of the body anchors with offsets and the headline (the
      // title) anchors snippet-only.
      const wanted = anchor.reviewItemId;
      const item = taskStore.listReviewItems(taskId).find((r) => r.id === wanted);
      if (!item) return j(404, { error: 'unknown-review-item' });
      // One open question at a time. A second anchored ask while the
      // item is already `waiting` would orphan the first — `revise`
      // only reads the NEWEST threaded question (`latestThreadedQuestion`),
      // so a buried one could never be answered. Refused before the
      // thread is created (not just before the info-request stamp),
      // so a refusal never leaves an orphan thread with nothing
      // recorded against it.
      if (reviewItemState(item) === 'waiting') {
        const openThreadId = latestThreadedQuestion(item)?.threadId;
        const owner = item.createdBy.trim() || 'the owner';
        return j(409, {
          error: 'waiting',
          message: `Already waiting on ${owner} — add to the open thread instead`,
          ...(openThreadId !== undefined ? { threadId: openThreadId } : {}),
        });
      }
      const range = locateReviewItemRange(item.review.detail, {
        text: anchor.snippet.text,
        ...(anchor.start !== undefined ? { start: anchor.start } : {}),
        ...(anchor.end !== undefined ? { end: anchor.end } : {}),
      });
      if (!range) {
        return j(400, {
          error: "anchor.start/end do not spell anchor.snippet.text in the item's current detail",
        });
      }
      // Store the LOCATED anchor, so a snippet-only ask still renders
      // at its offsets.
      anchor = {
        kind: 'review-item',
        reviewItemId: item.id,
        snippet: { text: range.text },
        ...(range.start !== undefined && range.end !== undefined
          ? { start: range.start, end: range.end }
          : {}),
      };
      itemAsk = { taskId, reviewItemId: item.id, range };
    }
    // `dedupe` reserves (docId, requestId) synchronously and runs
    // this closure at most once for however many duplicate requests
    // arrive while it is in flight — the write AND the review-item
    // side effects it triggers, so a concurrent repeat never fires
    // `requestMoreInfoOnReview` a second time either.
    let gate: ThreadReviewGate | undefined;
    const { value: t } = await threadRequestDedup.dedupe(
      docId,
      requestId,
      text,
      identityKey,
      async () => {
        const created = await docStore.postComment(docId, null, user, text, anchor, {
          generate: !visitor,
          ...(declared.review ? { review: declared.review } : {}),
          ...(voice ? { voice } : {}),
          ...(pageEdits ? { pageEdits } : {}),
          ...viaOpt,
          ...addressed.opt,
        });
        recordOpener(created);
        if (created && itemAsk?.range) {
          const asked = taskStore.requestMoreInfoOnReview(
            itemAsk.taskId,
            itemAsk.reviewItemId,
            text,
            { actor: user, threadId: created.id, range: itemAsk.range },
          );
          if (asked.ok) taskProjection.refreshTask(asked.task);
        }
        if (created && declared.review) {
          // Judged before it is announced, and before this route
          // answers — see `gateThreadDeclaration`. Inside the dedupe
          // closure so a duplicated request cannot spend a second
          // judge call on one filing.
          gate = await gateThreadDeclaration(docId, created, declared.review, user);
        }
        return created;
      },
    );
    const handoff = threadUrl(docId, Boolean(visitor));
    const settled = t ? (docStore.getThread(docId, t.id) ?? t) : null;
    return t && settled
      ? j(
          200,
          answerAs<ThreadCreateAnswer>({
            thread: settled,
            ...createdFields(declared.advice, handoff, declaredItemId(docId, settled)),
            // `gate` is undefined on a DEDUPLICATED request — it never
            // ran the closure — so the hold is read back off the stored
            // payload rather than dropped. See `recordedThreadHold`.
            ...heldFields(gate ?? recordedThreadHold(docId, settled, declared.review)),
          }),
        )
      : j(500, { error: 'could not create thread' });
  }
  if (rest === 'threads/by_find' && req.method === 'POST') {
    const body = sent<ThreadByFindBody>(await safeJson(req));
    const author = authorFor(body?.author);
    const text = body?.text as string | undefined;
    const find = body?.find ? String(body.find) : '';
    if (!author || !text || find.length === 0) {
      return j(400, { error: 'author + text + find required' });
    }
    const declared = withGoal(reviewFromBody(body?.review, text));
    if (!declared.ok) return j(400, { error: declared.error });
    const addressed = addressedOpt(body, declared.review);
    if ('refusal' in addressed) return addressed.refusal;
    // Visitor-authored text becomes the entire prompt on this route.
    const writeOpts = {
      generate: !visitor,
      ...(declared.review ? { review: declared.review } : {}),
      ...addressed.opt,
    };
    // An app or a mock holds no text of its own to find: the words are the
    // page's, and the anchor is the widget's (`page-thread.ts`).
    const type = rq.doc.meta.type;
    let res: Awaited<ReturnType<typeof docStore.createThreadByFind>>;
    if (isPageDoc(type)) {
      const plan = await planPageThread({
        type,
        ...(rq.doc.meta.sourceUrl ? { origin: rq.doc.meta.sourceUrl } : {}),
        workspaceId: rq.scope?.workspaceId ?? resolveWorkspaceForDoc(docId),
        docId,
        find,
        path: body?.path,
        suggest: body?.suggest,
        narrowed: (['contextBefore', 'contextAfter', 'occurrence'] as const).some(
          (k) => body?.[k] != null,
        ),
      });
      if (!plan.ok) return j(400, { error: plan.error });
      const pageSuggestion = plan.suggestion ? { pageSuggestion: plan.suggestion } : {};
      const t = await docStore.postComment(docId, null, author, text, plan.anchor, {
        ...writeOpts,
        ...pageSuggestion,
        ...viaOpt,
      });
      res = t ? { ok: true, thread: t } : { ok: false, error: 'no-doc' };
    } else if (body?.suggest !== undefined) {
      return j(400, {
        error: 'suggest is for app and mock pages. On this doc, use find_and_replace with suggest.',
      });
    } else {
      res = await docStore.createThreadByFind(
        docId,
        {
          find,
          contextBefore: body?.contextBefore ? String(body.contextBefore) : undefined,
          contextAfter: body?.contextAfter ? String(body.contextAfter) : undefined,
          occurrence: typeof body?.occurrence === 'number' ? Number(body.occurrence) : undefined,
        },
        author,
        text,
        writeOpts,
      );
    }
    if (res.ok) recordOpener(res.thread);
    const findGate =
      res.ok && declared.review
        ? await gateThreadDeclaration(docId, res.thread, declared.review, author)
        : undefined;
    const docLink = threadUrl(docId, Boolean(visitor));
    const found = res.ok ? (docStore.getThread(docId, res.thread.id) ?? res.thread) : null;
    // A page thread's link opens its page with the thread selected.
    const findHandoff =
      docLink && found && isPageDoc(type) ? pageThreadLink(docLink, found) : docLink;
    return res.ok && found
      ? j(
          200,
          answerAs<ThreadCreateAnswer>({
            thread: found,
            ...createdFields(declared.advice, findHandoff, declaredItemId(docId, found)),
            ...heldFields(findGate),
          }),
        )
      : j(409, res);
  }
  return undefined;
}
