/**
 * The vocabulary every `/api/docs/...` route module shares: the context and
 * request shapes all four of them take, and the three body parsers more than
 * one of them calls.
 *
 * It mirrors `task-routes-context.ts`, and for the reason that file gives.
 * `routes/docs.ts` used to hold this, which made the entry-point module its
 * own siblings' dependency: `doc-resource.ts`, `doc-threads-routes.ts` and
 * `doc-edit-routes.ts` are called BY `docs.ts` and imported types back OUT of
 * it, so the docs family was wired the opposite way round from the tasks
 * family next door. Same routes, same order, one home for the shared names.
 *
 * `ThreadReviewGate` is re-exported rather than declared: the gate that
 * produces it is `review-gate.ts`, a service, and a service may not import a
 * type out of `routes/`.
 */
import type {
  DocMeta,
  DocType,
  ReviewPayload,
  Thread,
  User,
  suggestOps,
} from '@claude-workspaces/core';
import type { AddresseeResult, AssigneeResult } from '../addressees.ts';
import type { AgentSpots } from '../agent-spots.ts';
import type { AnswerCoverage } from '../answer-coverage.ts';
import type { DocStore, LiveDoc } from '../doc-store.ts';
import type { IdentityRecord } from '../identities.ts';
import type { createLeadPresenceMonitor } from '../lead-presence.ts';
import type { ShareTarget } from '../middleware/host-guard.ts';
import { isOutsider } from '../middleware/lead-scope.ts';
import type { WorkspaceScope } from '../middleware/workspace-scope.ts';
import type { LinkedDockItem } from '../mockup-linked-items.ts';
import type { ReadyWorkNudger } from '../ready-nudge.ts';
import type { GateRunOpts, HeldFields, ThreadReviewGate } from '../review-gate-types.ts';
import type { AnswerProofInputs } from '../review-items/answer-proof.ts';
import type { ScopedEditGuard } from '../scoped-edit-guard.ts';
import type { AccessProposals } from '../share/access-proposals.ts';
import type { BoardRole } from '../share/board-role.ts';
import type { ThreadSummarizer } from '../summarize.ts';
import type { AssigneeWarningFor } from '../task-assignee-reach.ts';
import type { TaskProjection } from '../task-projection.ts';
import type { BoardWorkspace, Task, TaskStore } from '../tasks.ts';
import type { ThreadOpenerProofs } from '../thread-opener-proofs.ts';
import type { ThreadRequestDedup } from '../thread-request-dedup.ts';
import type { createWebhookDispatcher } from '../webhooks.ts';
import type { ScopedEditFields } from './doc-threads-contract.ts';
import type { Sent } from './route-contract.ts';

export type { ThreadReviewGate };

type FileStateCaller = Pick<DocRouteRequest, 'visitor' | 'leadBoard' | 'scope'>;

/** Whether an answer tells this caller how the file behind a doc is doing
 *  (`syncError`, `sourceParked`): the owner's agents and the board's own lead. */
function readsFileState(rq: FileStateCaller): boolean {
  return !isOutsider(rq.visitor, rq.leadBoard, rq.scope?.workspaceId);
}

/** A doc's content as this caller reads it. */
export function contentView(
  doc: NonNullable<ReturnType<DocStore['getDoc']>>,
  rq: FileStateCaller,
): object {
  if (readsFileState(rq)) return doc;
  const { syncError: _syncError, sourceParked: _sourceParked, ...content } = doc;
  return content;
}

/** Attach the doc's pending syncError (if any) to a successful edit-tool
 *  response. Agents read edit results, not get_doc — so this is the surface
 *  where a disk↔doc conflict actually reaches whoever can fix it. Used by
 *  both `doc-threads-routes.ts` and `doc-edit-routes.ts`, which is why it
 *  stays here rather than moving with either. The file half follows
 *  `readsFileState`; any other caller gets only the integrity note, which is
 *  about the text they wrote. */
export function withSyncError(
  docStore: DocStore,
  docId: string,
  body: object,
  rq: FileStateCaller,
): object {
  const syncError = readsFileState(rq) ? docStore.getSyncError(docId) : undefined;
  // The write just landed: ask whether it left markdown syntax sitting in the
  // doc as literal characters. This is the only signal for that family of
  // corruption — the verb returns ok and the file on disk serializes back
  // correctly, so a reader of the rendered page is otherwise the first to
  // know. A disk conflict is the more urgent of the two, so it leads and the
  // integrity note is appended rather than replacing it.
  const literal = docStore.literalMarkdownSyncError(docId);
  if (syncError && literal) {
    return {
      ...body,
      syncError: { ...syncError, message: `${syncError.message}; ${literal.message}` },
    };
  }
  const combined = syncError ?? literal;
  return combined ? { ...body, syncError: combined } : body;
}

/** Sentinel for a `placement` body value that is present but not one of the
 *  two known values — the route answers 400 rather than silently splicing at
 *  the default position (an insert in the wrong place is a structure edit
 *  the caller then has to hunt down and undo). Used by both
 *  `doc-threads-routes.ts` and `doc-edit-routes.ts`. */
export const PLACEMENT_INVALID = Symbol('placement-invalid');

/** Parse an insert_blocks body's optional `placement`. Absent → undefined
 *  (core defaults to 'after-block', the historical behavior). */
export function parsePlacement(
  value: unknown,
): 'after-block' | 'top-level' | undefined | typeof PLACEMENT_INVALID {
  if (value === undefined || value === null) return undefined;
  if (value === 'after-block' || value === 'top-level') return value;
  return PLACEMENT_INVALID;
}

/** What a scoped edit's body says about the stale-write rule: whose reads to
 *  judge it by, and whether the caller confirmed writing over a person's
 *  change. Used by both `doc-threads-routes.ts` and `doc-edit-routes.ts`. */
export function scopedEditGuard(
  body: Sent<ScopedEditFields> | null,
  authorFor: (claimed: unknown) => User | undefined,
): ScopedEditGuard {
  const reader = authorFor(body?.author)?.id;
  return {
    ...(reader !== undefined ? { reader } : {}),
    confirm: body?.confirmOverwriteHumanEdits === true,
  };
}

/** Parse a `suggest: true` request body's `author` field into a
 *  SuggestionAuthor. Requires `id` + `name`; `color` defaults so a caller
 *  that omits it (unlikely — MCP always sends the full identity) still
 *  produces an attributable proposal instead of a 400. Used by both
 *  `doc-threads-routes.ts` and `doc-edit-routes.ts`. */
export function parseSuggestionAuthor(
  body: Record<string, unknown> | null,
): suggestOps.SuggestionAuthor | null {
  const a = body?.author as { id?: unknown; name?: unknown; color?: unknown } | undefined;
  if (!a || typeof a.id !== 'string' || a.id.length === 0) return null;
  if (typeof a.name !== 'string' || a.name.length === 0) return null;
  return { id: a.id, name: a.name, color: typeof a.color === 'string' ? a.color : '#888888' };
}

/** The long-lived collaborators these routes need, built once per server. */
export interface DocRoutesContext {
  /** Doc store — every route here is an operation on one. */
  docStore: DocStore;
  /** Where an agent points, in its boards' presence rooms. */
  agentSpots: AgentSpots;
  /** An agent's progress mark landed on a thread (`slow-comments.ts` times
   *  a person's mock comment to its done mark). */
  onThreadProgress: (
    threadId: string,
    state: 'working' | 'done' | 'open',
    author: unknown,
    estimateMinutes?: number,
  ) => void;
  /** Whether `path` is under one of `boardId`'s registered roots
   *  (`board-socket-roots.ts`), for a lead's rewrite of a bound doc. */
  leadWritable: (boardId: string, path: string) => boolean;
  /** The board whose own socket `req` arrived on, or null (TCP). A lead on
   *  that socket is on this machine, which a lead by the seat may not be. */
  boardOfSocket: (req: Request) => string | null;
  /** The board task store — doc↔board membership, and the rows a doc carries. */
  taskStore: TaskStore;
  /** The ydoc projection of the store, refreshed after writes that emit no
   *  store event. */
  taskProjection: TaskProjection;
  /** Webhook fan-out for thread events. */
  webhooks: ReturnType<typeof createWebhookDispatcher>;
  /** Who is holding the lead seat, for the doc page's presence chip. */
  leadPresence: ReturnType<typeof createLeadPresenceMonitor>;
  /** Wakes the lead when a row it owns becomes ready. */
  readyNudger: ReadyWorkNudger;
  /** Whether an answer covered every question an item asks. Absent: every
   *  answer closes its item. See `answer-coverage.ts`. */
  answerCoverage?: AnswerCoverage;
  /** Collapses concurrent identical thread requests onto one answer. */
  threadRequestDedup: ThreadRequestDedup<Thread | null>;
  /** The thread summarizer, or null when generation is not opted into. */
  summarizer: ThreadSummarizer | null;
  /** The data directory — read for the mockup capture's output path. */
  dataDir: string;
  /** File an access card for the owner's approval (`share/access-proposals.ts`):
   *  the component folder grant's only path. Absent, nothing is filed. */
  proposeAccess?: AccessProposals['propose'];
  /** The Google Maps browser key, for `routes/doc-map-key.ts`. Absent, a
   *  Google map draws on its fallback. */
  googleMapsKey?: string;

  /** JSON response helper — status plus body, no CORS (the per-request
   *  wrapper in createServer adds that, because it knows the Origin). */
  j: (status: number, body: unknown) => Response;
  /** Parse a request body, answering null rather than throwing. */
  safeJson: (req: Request) => Promise<Record<string, unknown> | null>;
  /** Attribution for a write that arrived with no author at all. */
  ANONYMOUS_ACTOR: User;

  /** Whether a string may be used as a doc id at all. */
  isValidDocId: (s: string) => boolean;
  /** An alias or an id → the doc's own id. */
  canonicalDocId: (addressed: string) => string;
  /** Where a doc's back arrow goes — the board or review that holds it. */
  backTargetFor: (
    docId: string,
    attachmentId?: string,
    prefer?: string,
  ) => { id: string; name: string } | null;
  /** The board a doc belongs to, or null. */
  resolveWorkspaceForDoc: (docId: string) => string | null;
  /** A comment's `to`, resolved against the roster of the boards this doc is
   *  on (`addressees.ts`). Absent `to` answers ok with no addressees. */
  addresseesFor: (docId: string, to: unknown, mentions?: unknown) => AddresseeResult;
  /** A review item's `assignee`, resolved against the same roster: a person
   *  on the board or `all` (`addressees.ts`). Absent answers ok, empty. */
  assigneeFor: (docId: string, raw: unknown) => AssigneeResult;
  /** What to tell the caller when a task's new owner will not hear of it, or
   *  undefined (`task-assignee-reach.ts`). */
  assigneeWarningFor: AssigneeWarningFor;
  /** Anyone besides the owner can reach the board: a share link, a member
   *  who redeemed one, or a share. */
  boardIsShared: (workspaceId: string) => boolean;
  /**
   * The doc page read this doc's record on a board: a reader's open of the
   * project file it holds (`noteOutputOpened`). Answers what its dock shows —
   * the ticket items that link it, and the run-output items still waiting on
   * the file, each marked as one the reader can mark read.
   */
  pageOpened: (workspaceId: string, docId: string, owner: boolean) => LinkedDockItem[];
  /** Decorate a doc's meta with its review URL. `precomputedHome` is the
   *  doc's board when a listing already resolved it off a shared index;
   *  `null` is a real answer (no board), `undefined` means "not supplied". */
  withReviewUrl: <T extends { docId: string; type: DocType; sourceUrl?: string }>(
    meta: T,
    precomputedHome?: string | null,
  ) => T & { reviewUrl?: string };
  /** doc id → the boards holding it, built once per request that needs it. */
  boardIndexForListing: () => Map<string, string[]>;
  /** Which boards hold a doc, answered off a prebuilt index. */
  boardsForDocIndexed: (index: Map<string, string[]>, meta: DocMeta) => Set<string>;
  /** Which board a doc calls home, answered off the same index. */
  homeForDocIndexed: (index: Map<string, string[]>, meta: DocMeta) => string | null;
  /** File a loose attachment under a board, minting Unfiled if needed. */
  fileUnderBoardWorkspace: (attachmentId: string, requested?: string) => string | undefined;
  /** Drop an attachment from every board that holds it. */
  unlinkFromEveryBoardWorkspace: (attachmentId: string) => void;
  /** The doc-thread URL a webhook or an SSE payload carries. */
  threadUrl: (docId: string, isVisitor: boolean) => string | undefined;

  /** Turn a "review this" ask into a filed review request. */
  fileReviewRequest: (
    docId: string,
    author: User,
    text: string,
  ) => Promise<{ threadId: string; requestedAt?: number } | null>;
  /** Put a comment-borne review declaration through the quality gate. */
  judgeThreadReview: (
    docId: string,
    threadId: string,
    commentId: string,
    review: ReviewPayload,
    author: User,
    /** `lessSpecific`: the filer's own reason why the honest answer is less
     *  specific than a standing hold asked for. Acted on only when the item
     *  is held. */
    runOpts?: GateRunOpts,
  ) => Promise<ThreadReviewGate>;
  /** Tell the addressee a comment-borne review item is waiting on them. */
  announceThreadReview: (
    docId: string,
    threadId: string,
    review: ReviewPayload,
    author: User,
  ) => void;
  /** Record that the gate held a comment-borne item, so a revision is judged
   *  against what was actually said. */
  recordedThreadHold: (
    docId: string,
    thread: Thread,
    review: ReviewPayload | undefined,
  ) => ThreadReviewGate | undefined;
  /** Run the gate over a declaration arriving on a comment. */
  gateThreadDeclaration: (
    docId: string,
    thread: Thread,
    review: ReviewPayload,
    author: User,
  ) => Promise<ThreadReviewGate>;
  /** The response fields a filing route adds when the gate held the item. */
  heldFields: (gate: ThreadReviewGate | undefined) => HeldFields;
  /** Replace a task's body markdown through the body doc. */
  rewriteTaskBody: (
    task: Task,
    markdown: string,
    opts: {
      actor?: { id: string; name: string; kind?: string };
      title?: string;
      reason?: string;
    },
  ) => { ok: true } | { ok: false; error: string };
  /** Parse a revise route's optional `revisedRange`. */
  parseRevisedRange: (
    raw: unknown,
  ) => { ok: true; range?: { start: number; end: number } } | { ok: false; error: string };
  /**
   * Every workspace an id belongs to — `shareWorkspacesOf`, the same resolver
   * the host guard scopes paths with. Read here for the fields the guard
   * cannot see, which are the ones a request names in its BODY: a promoted
   * row's cross-references. See `share/ref-scope.ts`.
   */
  workspacesOfDoc: (id: string) => string[];
  /** Which threads an agent's own token opened (`thread-opener-proofs.ts`). */
  threadOpenerProofs: ThreadOpenerProofs;
  /** The agent this request's verified `at1` names, or null
   *  (`verifiedLocalAgent`, auth/agent-token.ts). */
  sessionAgentOf: (req: Request) => string | null;
}

/** What only this request knows. */
export interface DocRouteRequest {
  /**
   * The board this canonical path named, and the remainder under it —
   * resolved once by `middleware/workspace-scope.ts`, which has already
   * refused an unknown board and a member filed on a different one.
   *
   * `undefined` when the path is not under `/workspaces/<id>/…` at all, and
   * that is what makes the resolution structural rather than remembered: a
   * resource route matches through `matchRest`, so with no scope it has no
   * remainder to match and cannot answer. Read `scope.workspaceId` for the
   * board rather than a body field — the path is the argument now.
   */
  scope?: WorkspaceScope<BoardWorkspace>;

  req: Request;
  url: URL;
  pathname: string;
  /** The share target this request resolved to, or null for a member. */
  visitor: ShareTarget | null;
  /** The author this request is allowed to claim. */
  authorFor: (claimed: unknown) => User | undefined;
  /** The 400 for an author that names a category rather than a person. */
  refuseCategoryAuthor: () => Response;
  /**
   * The 403 for a Regular User on an act only this board's owner may perform,
   * or `null` when the caller is its owner. Same function the task routes
   * hold; a doc thread can carry an owner-only ask too, and one reading of
   * "is this its owner" is the whole point of routing both through
   * `requireOwner` (`request-admission.ts`).
   */
  requireOwner: (workspaceId: string) => Response | null;
  /**
   * What this caller may DO on a board: `owner` or `member`, the admission
   * gate's own verdict (`roleFor` there). Held beside `requireOwner` — which
   * is this same answer turned into a refusal — because the answer itself is
   * what a review item's `review_item.answered` row records, and a second
   * reading of "is this the owner" is the drift `requireOwner` exists to
   * prevent. An owner reaching their own board through the share hostname
   * reads `owner` here and `visitor !== null` beside it, which is exactly the
   * case a `!visitor` shortcut would get wrong.
   */
  roleFor: (workspaceId: string) => BoardRole;
  /** The 403 for a member below `need` on this board, or `null` (the
   *  admission gate's `refuseBelow`). */
  refuseBelow: (workspaceId: string, need: 'comment' | 'edit') => Response | null;
  /** The doc meta a REST reply carries — redacted when the caller is a share
   *  visitor, which is why it is per-request rather than per-server. */
  metaFor: <T extends DocMeta>(meta: T) => Record<string, unknown>;
  /** Attach the §-chips for the tasks a doc's thread produced. Per-request
   *  for the same reason: what a visitor is shown is narrower. */
  withTaskChips: <T extends { id: string }>(docId: string, t: T) => T;
  /** The agent and board a board agent token (`at2`) on this request proved,
   *  or a board's own socket did (`tokenId` is then `BOARD_SOCKET_TOKEN_ID`),
   *  or null/absent when neither did. */
  boardAgent?: { agentId: string; boardId: string; tokenId?: string } | null;
  /** The board this request is that board's lead on (the admission gate's
   *  `leadBoard`, `middleware/lead-scope.ts`), or null/absent. */
  leadBoard?: string | null;
  /** The identity Access or the session cookie proved, or null — never a
   *  body's claim or an agent token. Read with `requestOriginFor` for owner
   *  proof (`share/owner-proof.ts`). Optional so a caller that does not pass
   *  it fails closed. */
  provenIdentityFor?: () => IdentityRecord | null;
  /** The origin this request was served on, scheme included. */
  requestOriginFor?: () => string;
  /** What this request proved about a person, read by every door that
   *  records an answer (`review-items/answer-proof.ts`). Undefined refuses
   *  every person's answer. */
  answerProof?: AnswerProofInputs;
}

/**
 * What only a `/api/docs/:id/...` resource-block route knows, on top of the
 * plain request: the doc `handleDocResourceRoutes` resolved from the path
 * (canonicalized — see that function), and the path remaining after the id,
 * tried by each of the three family handlers in turn.
 */
export interface DocResourceRouteRequest extends DocRouteRequest {
  /** The doc this resource route is operating on. */
  docId: string;
  /** The doc for `docId`, already confirmed to exist. */
  doc: LiveDoc;
  /** The path after `/api/docs/:id/`, e.g. `''`, `threads`, `content`. */
  rest: string;
}
