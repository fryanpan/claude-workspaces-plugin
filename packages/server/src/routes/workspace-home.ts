import { parseThreadReviewItemId } from '@claude-workspaces/core';
import { classifyActor } from '../actor-identity.ts';
import { forYouRowOf } from '../for-you.ts';
import { isOutsider } from '../middleware/lead-scope.ts';
import { matchRest, restIs } from '../middleware/workspace-scope.ts';
import { reviewItemViewedEvent } from '../review-items/analytics.ts';
import { recentTicketAnswers } from '../review-items/answer-change.ts';
import { legacyDecisionItem } from '../review-items/derive.ts';
import { taskIdOfBodyDoc } from '../task-row.ts';
/**
 * The Home queue: where a review item lives, what is waiting on a person, and the instructions above it.
 *
 * Lifted verbatim out of `createServer`'s request closure; the handlers
 * read their collaborators off `WorkspaceRoutesContext` instead of the scope.
 */
import { LEGACY_REVIEW_ITEM_ID } from '../tasks.ts';
import { wantsJson } from '../workspace-path.ts';
import type { ResolveReviewItemAnswer } from './review-items-contract.ts';
import { answerAs } from './route-contract.ts';
import type { WorkspaceRouteRequest, WorkspaceRoutesContext } from './workspace-routes-context.ts';

/** Answers the routes below, or `undefined` when the path is none of them. */
export async function handleWorkspaceHome(
  ctx: WorkspaceRoutesContext,
  rq: WorkspaceRouteRequest,
): Promise<Response | undefined> {
  const {
    taskStore,
    docStore,
    homeBriefs,
    j,
    safeJson,
    homePayload,
    reviewItemsFor,
    boardRankOf,
    forYouFor,
    threadSeen,
    sse,
    mentionTargetsFor,
    resolveWorkspaceForDoc,
    boardsForDoc,
    docWithheldFrom,
  } = ctx;
  const { req, pathname, scope, url, visitor, authorFor, roleFor } = rq;
  /**
   * WHOSE marker this request may move or read.
   *
   * Everything in the Home payload is per person — the caught-up marker, the
   * brief written against it — and until this line the person came from the
   * request itself: `?user=` on the GET, `author.name` on the POST. On a
   * board with more than one member that is one person naming another and
   * being served their queue, or moving their marker, which the member
   * boundary otherwise forbids everywhere else.
   *
   * `authorFor` is the server's own verdict and already ranks the proofs: a
   * Cloudflare Access email or a session outranks whatever the body claims,
   * and a share visitor with nothing proven is their own stable guest. So a
   * VERIFIED caller is whoever was verified, full stop.
   *
   * It answers undefined for the caller every other route lets speak for
   * itself — an agent or the owner over loopback, with no session at all —
   * and those fall back to the name the request supplies, exactly as before.
   * That is the same boundary `authorFor` draws for attribution on every
   * write, rather than a second rule about markers.
   *
   * The key is still the display NAME, not the identity id, because that is
   * what the stored markers hold; two verified people whose display names
   * collide share a marker, which is a pre-existing property of the store and
   * not something this line makes worse.
   */
  const verifiedPerson = (claimed: unknown): string => authorFor(claimed)?.name?.trim() ?? '';
  /** The PERSON reading, by the server's own verdict, or null for an agent
   *  or a caller that proved nobody. Keyed by identity id, the id a tag
   *  and an assignee carry (`addressees.ts`). */
  const forYouViewer = () => {
    const who = authorFor(undefined);
    return who && classifyActor(who) === 'person' ? who : null;
  };
  // The human's queue, to the board's agent-side `next` below: every
  // open thread across this workspace's tasks and docs that is ASKING
  // a person something — an unanswered agent comment with a direct
  // question in it, OR a declared item nobody has answered, which
  // stays whatever else is said in the thread. A status note is not a
  // row (Bryan, 2026-08-21 — see `ReviewBand` in review-queue.ts).
  // Decisions are NOT here — the board already holds every task, so
  // shipping them again would put the priority rule in two places;
  // the client merges the two halves and orders them (see
  // `reviewQueue` in board-review-model).
  //
  // One request rather than one per doc: a board with forty tasks is a
  // board with forty docs, and the strip has to be right at first
  // paint or it is not a "what do I look at next" surface.
  // WHERE a review item lives, from its bare id — the lookup that makes
  // `reviewItemId` a universal address. Two id families, two answers
  // from one route: a derived `rt-…` id decodes to the doc-thread
  // triple it encodes (verified to still exist before it is answered —
  // a decodable id is a claim, not a fact), and a minted `r-…` id is
  // found on whichever ticket holds it. The fixed r-legacy id is on
  // every legacy-decision ticket at once, so alone it addresses
  // nothing and is refused by name.
  const reviewItemResolveMatch = matchRest(scope, /^review-items\/([^/]+)$/);
  if (reviewItemResolveMatch && req.method === 'GET') {
    if (isOutsider(visitor, rq.leadBoard, scope?.workspaceId))
      return j(403, { error: 'not available to share visitors' });
    const reviewItemId = decodeURIComponent(reviewItemResolveMatch[1] ?? '');
    if (reviewItemId === LEGACY_REVIEW_ITEM_ID) {
      return j(400, {
        error: 'ambiguous',
        message:
          "every legacy-decision ticket derives this same id — address the ticket's own decision with its taskId and no reviewItemId",
      });
    }
    const threadAddress = parseThreadReviewItemId(reviewItemId);
    if (threadAddress) {
      const { docId, threadId, commentId } = threadAddress;
      const comment = docStore.getThread(docId, threadId)?.comments.find((c) => c.id === commentId);
      if (!comment?.review) return j(404, { error: 'unknown-review-item' });
      // The workspace scope has already held the id to this board. A lead is
      // told this board even when the doc is on another one too: it may act
      // only here, and the other board is not its business.
      const workspaceId = visitor ? scope?.workspaceId : resolveWorkspaceForDoc(docId);
      return j(
        200,
        answerAs<ResolveReviewItemAnswer>({
          reviewItemId,
          kind: 'doc-thread',
          docId,
          threadId,
          commentId,
          // `resolveWorkspaceForDoc` answers `null`, never `undefined`, so
          // it is turned into `undefined`, which the JSON drops — otherwise a
          // doc no board holds ships `workspaceId: null` and
          // `set_review_item_criteria` reads the key as present and PUTs
          // `/workspaces/null/...`.
          workspaceId: workspaceId ?? undefined,
        }),
      );
    }
    const found = taskStore.findReviewItem(reviewItemId);
    if (!found) return j(404, { error: 'unknown-review-item' });
    return j(
      200,
      answerAs<ResolveReviewItemAnswer>({
        reviewItemId,
        kind: 'task-item',
        taskId: found.taskId,
        workspaceId: found.workspaceId,
      }),
    );
  }
  /**
   * "I have SEEN this" — the browser's beacon, and the only door
   * `review_item.viewed` is written through.
   *
   * WHY IT SITS HERE. This is the Home family, which is where a review item
   * is addressed by its bare id already: the resolve route above decodes the
   * same two id families, against the same two stores, and a second copy of
   * that resolution somewhere else is the drift this repo keeps paying for.
   *
   * WHY THE ID IS IN THE BODY rather than the path. `review-items/<id>/…`
   * would need its own arm in `shareScopeAllows`'s member dispatch — a switch
   * in the file that decides what a share visitor may reach. A named verb at
   * the collection is the shape that file already has a table row for
   * (`goals/add` sits exactly where a band id goes for the same reason), so
   * the widening is one table entry a reviewer can read rather than a new
   * branch in the guard.
   *
   * NOTHING IS TAKEN FROM THE BODY BUT IDS TO LOOK UP. `taskId` is the
   * server's answer, never the caller's: a ticket item's task comes off
   * `findReviewItem`, a doc-thread item's off its own docId. `isOwner` is
   * `roleFor` — the admission gate's verdict — so a body claiming to be the
   * owner claims nothing. An id that resolves to no live item is a 404, which
   * is what stops the log filling with rows for items that never existed.
   */
  if (restIs(scope, 'review-items/viewed') && scope && req.method === 'POST') {
    const { workspaceId } = scope;
    const body = await safeJson(req);
    const author = authorFor(body?.author);
    if (!author) return j(400, { error: 'author required' });
    const reviewItemId = typeof body?.reviewItemId === 'string' ? body.reviewItemId : '';
    if (reviewItemId === '') return j(400, { error: 'reviewItemId required' });
    // The task the item hangs on, as the SERVER reads it. `undefined` means
    // the item hangs on a doc that is not a ticket body, which is a real
    // shape rather than a failure — an ask declared on an ordinary review
    // doc's thread has no row.
    let taskId: string | undefined;
    const threadAddress = parseThreadReviewItemId(reviewItemId);
    if (threadAddress) {
      const { docId, threadId, commentId } = threadAddress;
      // A decodable id is a claim, not a fact — the same sentence the resolve
      // route above carries, and the same check behind it.
      const comment = docStore.getThread(docId, threadId)?.comments.find((c) => c.id === commentId);
      if (!comment?.review) return j(404, { error: 'unknown-review-item' });
      // EVERY board holding the doc, not the one `resolveWorkspaceForDoc`
      // picks: two boards can hold the same doc, and a reader who met the ask
      // on the second one met it just as truly. Asking the single-answer
      // resolver would 404 that reader's beacon and lose the row, while the
      // answer they then give — attributed to the board the request named —
      // would land with no viewed row to subtract from.
      if (!boardsForDoc(docId).has(workspaceId)) {
        return j(404, { error: 'unknown-review-item' });
      }
      taskId = taskIdOfBodyDoc(docId) ?? undefined;
    } else if (reviewItemId === LEGACY_REVIEW_ITEM_ID) {
      // Every legacy-decision ticket derives this one id, so alone it
      // addresses nothing. The caller names the row, and the row is checked
      // against the board in the path before it is believed.
      const claimed = typeof body?.taskId === 'string' ? body.taskId : '';
      const task = claimed === '' ? undefined : taskStore.getTask(claimed);
      if (!task || task.workspaceId !== workspaceId) {
        return j(404, { error: 'unknown-review-item' });
      }
      // And the ticket has to actually DERIVE the item. Naming a task on the
      // right board is not naming an item: an ordinary ticket — one that
      // never asked for a decision — would otherwise take a viewed row for an
      // ask that does not exist on it, from a stale tab or a hand-written
      // POST. `legacyDecisionItem` is the same derivation the queue and the
      // board projection read, so nothing here can disagree with what a
      // reader was actually shown.
      if (!legacyDecisionItem(task)) {
        return j(404, { error: 'unknown-review-item' });
      }
      taskId = task.id;
    } else {
      const found = taskStore.findReviewItem(reviewItemId);
      if (!found || found.workspaceId !== workspaceId) {
        return j(404, { error: 'unknown-review-item' });
      }
      taskId = found.taskId;
    }
    taskStore.emit(
      reviewItemViewedEvent({
        workspaceId,
        reviewItemId,
        ...(taskId !== undefined ? { taskId } : {}),
        actorId: author.id,
        isOwner: roleFor(workspaceId) === 'owner',
        ts: Date.now(),
      }),
    );
    return j(200, { ok: true });
  }
  const wsReviewMatch = pathname.match(/^\/workspaces\/([^/]+)\/review-items$/);
  if (wsReviewMatch && scope && req.method === 'GET') {
    // The board itself comes off the scope. `middleware/workspace-scope.ts`
    // resolved it once, above every handler, so the lookup and the 404 that
    // used to open this block are DELETED rather than left dormant — there
    // is no second copy of "does this board exist" here to drift.
    const { workspaceId, board: workspace } = scope;
    // The reader's own level rides along, because the queue is where a card
    // has to decide whether to offer an act this reader cannot perform. One
    // read rather than two: a card that asked separately would paint its
    // controls first and learn afterwards, which is the flicker a person
    // reads as "it let me, then took it back". `roleFor` is the admission
    // gate's own verdict, so this cannot disagree with what a write is
    // refused by.
    // Two facts, not one. `role` is who the reader is; `canAnswerSecrets` is
    // whether the secrets door is reachable from where they are standing, and
    // the two come apart for a board owner who opened the board through a
    // share hostname. That door is `trusted-local` — the host guard admits
    // only a local or Access-verified operator host — so a remote owner's
    // submission is refused in admission whatever their role says. Sending
    // the role alone had the card offer them a control that could never
    // succeed. Derived from `visitor`, which is the same signal the guard
    // turns on, so this cannot drift from what a write is refused by.
    const role = roleFor(workspaceId);
    // An ask on a file of a local-only folder names the file and quotes it,
    // so off the box it is left out rather than sent (attachment-privacy.ts).
    // Each row carries its board lead's rank when one counts, so the board's
    // queue can put ranked rows first (`ReviewRanks.setBoard`).
    const all = reviewItemsFor(workspace)
      .filter((item) => !('docId' in item) || !docWithheldFrom(req, item.docId))
      .map((item) => {
        const boardRank = boardRankOf?.(workspaceId, item);
        return boardRank === undefined ? item : { ...item, boardRank };
      });
    // A person reading gets THEIR "For you": the asks assigned to them or the
    // team, and the tags and replies aimed at them (`for-you.ts`). A caller
    // that proved no person — an agent's REST read — gets the whole queue.
    const viewer = forYouViewer();
    const mine = viewer ? forYouFor(workspace, viewer.id, all) : null;
    return j(200, {
      workspaceId,
      items: mine ? mine.items : all,
      ...(mine && viewer
        ? {
            forYou: {
              viewer: { id: viewer.id, name: viewer.name },
              rows: mine.rows.filter((r) => !docWithheldFrom(req, r.docId)),
            },
          }
        : {}),
      you: { role, canAnswerSecrets: !visitor && role === 'owner' },
      // What was answered in the last day, so Home can offer a way back to
      // an answer given by mistake. Ticket items only: the task projection
      // already ships every one of these answers to the same readers.
      answered: recentTicketAnswers(
        taskStore
          .listTasks(workspaceId)
          .map((t) => ({ id: t.id, reviews: taskStore.listReviewItems(t.id) })),
        Date.now(),
      ),
    });
  }
  // "For you" (`for-you.ts`): the reader opened a thread. Its tag or reply
  // row leaves once they have, until somebody writes on it again. Recorded per proven
  // person, so the row clears on every device they read from.
  if (restIs(scope, 'home/seen') && req.method === 'POST') {
    const viewer = forYouViewer();
    if (!viewer) return j(403, { error: 'a person must be signed in to mark a thread read' });
    const body = await safeJson(req);
    const docId = typeof body?.docId === 'string' ? body.docId : '';
    const threadId = typeof body?.threadId === 'string' ? body.threadId : '';
    if (!docId || !threadId || docId.length > 300 || threadId.length > 200) {
      return j(400, { error: 'docId and threadId are required' });
    }
    // Only a thread on a doc this board holds: the record is keyed by what
    // the caller sends, so an id from another board is refused, not stored.
    const row = taskIdOfBodyDoc(docId);
    const rowBoard = row
      ? (taskStore.getTask(row)?.workspaceId ?? taskStore.getGoalRow(row)?.workspaceId)
      : undefined;
    const onBoard = scope.board.docIds.includes(docId) || rowBoard === scope.workspaceId;
    const thread = onBoard ? docStore.peekThreads(docId).find((t) => t.id === threadId) : undefined;
    if (!thread) return j(404, { error: 'no such thread on this board' });
    // When the mark takes a row off this reader's For you, every page on the
    // board re-reads its own, so their other tabs and devices drop it too. An
    // open that changes no row sends nothing. Wordless and pages only: it
    // names no reader and no thread, and wakes no agent.
    const rowAt = (seen: number) =>
      forYouRowOf(thread, { docId, where: '' }, viewer.id, seen) !== null;
    const hadRow = rowAt(threadSeen.seenAt(viewer.id, docId, threadId));
    const now = Date.now();
    if (threadSeen.markSeen(viewer.id, docId, threadId, now) && hadRow && !rowAt(now)) {
      sse.broadcastTransient(
        `ws~${scope.workspaceId}`,
        { event: 'thread.seen' },
        { skipAgentStreams: true },
      );
    }
    return j(200, { ok: true });
  }
  // A composer's @ list: who on this board may be tagged. The same people a
  // member already sees on the board's presence strip and access list.
  if (restIs(scope, 'mentions') && req.method === 'GET') {
    // Not the reader: a tag of yourself reaches nobody new.
    const me = forYouViewer()?.id;
    return j(200, {
      targets: mentionTargetsFor(scope.workspaceId).filter((t) => t.id !== me),
    });
  }
  // ── Home pane (§ approved home-pane design) ──────────────────────
  // GET: the brief + marker + instructions for ONE person. `user` is
  // required because everything in the payload is per person — an
  // anonymous read would silently share one marker between everyone.
  const wsHomeMatch = pathname.match(/^\/workspaces\/([^/]+)\/home$/);
  // `?format=json`, for the reason `GET /workspaces/<id>` carries the same
  // gate: `home` is one of the board's four page tabs.
  if (wsHomeMatch && scope && req.method === 'GET' && wantsJson(url)) {
    // The board itself comes off the scope. `middleware/workspace-scope.ts`
    // resolved it once, above every handler, so the lookup and the 404 that
    // used to open this block are DELETED rather than left dormant — there
    // is no second copy of "does this board exist" here to drift.
    const workspace = scope.board;
    const person = verifiedPerson(undefined) || (url.searchParams.get('user') ?? '').trim();
    if (person === '') {
      return j(400, { error: 'user is required — the read marker and brief are per person' });
    }
    return j(200, homePayload(workspace, person, Date.now(), forYouViewer()?.id));
  }
  // "Mark caught up": move the reader's marker. `at` supports undo —
  // the response names what it replaced, and posting that value back
  // restores it (0 = never read). A removal must be reversible.
  const wsHomeReadMatch = pathname.match(/^\/workspaces\/([^/]+)\/home\/read$/);
  if (wsHomeReadMatch && scope && req.method === 'POST') {
    // The board itself comes off the scope. `middleware/workspace-scope.ts`
    // resolved it once, above every handler, so the lookup and the 404 that
    // used to open this block are DELETED rather than left dormant — there
    // is no second copy of "does this board exist" here to drift.
    const { workspaceId } = scope;
    const body = await safeJson(req);
    const person =
      verifiedPerson(body?.author) ||
      String((body?.author as { name?: unknown } | undefined)?.name ?? '').trim();
    if (person === '') return j(400, { error: 'author.name is required' });
    const at =
      typeof body?.at === 'number' && Number.isFinite(body.at) && body.at >= 0
        ? body.at
        : Date.now();
    return j(200, { ok: true, ...homeBriefs.markRead(workspaceId, person, at) });
  }
  // "Save & Update Summary": the instructions persist workspace-wide
  // and apply to this summary and future summaries. Every cached brief
  // is dropped (they were written under the old instructions), and the
  // response is the full home payload so the caller repaints — with
  // `generating` true when a summarizer is wired, because the drop
  // makes every brief stale by construction.
  const wsHomeInstrMatch = pathname.match(/^\/workspaces\/([^/]+)\/home\/instructions$/);
  if (wsHomeInstrMatch && scope && req.method === 'PUT') {
    // The board itself comes off the scope. `middleware/workspace-scope.ts`
    // resolved it once, above every handler, so the lookup and the 404 that
    // used to open this block are DELETED rather than left dormant — there
    // is no second copy of "does this board exist" here to drift.
    const { workspaceId, board: workspace } = scope;
    const body = await safeJson(req);
    // The instructions are the BOARD's, not this person's — `person` only
    // decides whose payload comes back — but it is read from the same place
    // for the same reason.
    const person =
      verifiedPerson(body?.author) ||
      String((body?.author as { name?: unknown } | undefined)?.name ?? '').trim();
    if (person === '') return j(400, { error: 'author.name is required' });
    const instructions = typeof body?.instructions === 'string' ? body.instructions : '';
    if (instructions.trim() === '') {
      return j(400, { error: 'instructions are required — to reset, save the default text' });
    }
    homeBriefs.setInstructions(workspaceId, instructions);
    return j(200, homePayload(workspace, person, Date.now(), forYouViewer()?.id));
  }
  return undefined;
}
