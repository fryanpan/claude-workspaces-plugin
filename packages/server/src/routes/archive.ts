/**
 * Archive and unarchive, for a review and for one free-standing doc.
 *
 * SOFT BY DEFAULT is the project rule these routes exist to keep: the `.ydoc`
 * is the durable record the analyses are rebuilt from, so a delete retires a
 * review rather than destroying it and `?purge=true` is how the destructive
 * half is asked for. The four routes and `DELETE /api/reviews/:id` are one
 * family because they share `archiveReview` and the board-relink bookkeeping
 * around it — a row pointing at a review that no longer loads is a dead end,
 * so archiving takes the row and the manifest remembers which boards to put
 * it back on.
 *
 * `deleteReview` is built here and handed back to `createServer`, because
 * `DELETE /workspaces/:id` (routes/workspace-delete.ts) fronts both verbs
 * and still calls it from further down the chain.
 *
 * Lifted verbatim out of `createServer`'s request closure, keeping its chain
 * position: after the agent attachments, before the board delete.
 * Dependencies arrive in an explicit context, following
 * `task-routes-context.ts`.
 */
import { attachmentIdOf } from '@claude-workspaces/core';
import type { DocStore } from '../doc-store.ts';
import type { ShareTarget } from '../middleware/host-guard.ts';
import { isOutsider } from '../middleware/lead-scope.ts';
import { type WorkspaceScope, matchRest, restIs } from '../middleware/workspace-scope.ts';
import {
  type ArchivedDoc,
  type ArchivedReview,
  listArchivedDocs,
  listArchivedReviews,
  readArchiveManifest,
  readDocArchiveManifest,
} from '../review-archive.ts';
import type { TaskProjection } from '../task-projection.ts';
import type { BoardWorkspace, TaskStore } from '../tasks.ts';
import type { ArchiveSetBody } from './attachments-contract.ts';
import type { ArchiveDocBody } from './doc-lifecycle-contract.ts';
import { sent } from './route-contract.ts';

/** Review-only delete. `DELETE /workspaces/<id>` still fronts both. */
const REVIEW_DELETE = /^attachments\/([^/]+)$/;

/**
 * What a board's lead is told when it archives or restores something another
 * board also holds. Archiving takes a doc off every board, and one board's
 * lead does not change another board; on this machine the owner can.
 */
const ON_ANOTHER_BOARD = {
  ok: false,
  error: 'on-another-board',
  message:
    'This is not filed on your board alone, and archiving or restoring it would change the other board too. Ask the owner to do it.',
} as const;

/** Whether every board that holds this, or holds a member of it, is `board`. */
function onlyOn(
  board: string | undefined,
  linked: readonly string[],
  members: Readonly<Record<string, readonly string[]>> = {},
): boolean {
  return (
    board !== undefined &&
    linked.length > 0 &&
    [...linked, ...Object.values(members).flat()].every((id) => id === board)
  );
}

/** An archive record as a board's lead reads it: no other board's id, and no
 *  folder on this machine. */
function forLead<
  T extends { linkedWorkspaces: string[]; root?: string; memberWorkspaces?: unknown },
>(manifest: T, board: string): Omit<T, 'root' | 'memberWorkspaces'> {
  const { root: _root, memberWorkspaces: _members, ...rest } = manifest;
  return { ...rest, linkedWorkspaces: [board] };
}

const answerForLead = <T extends { manifest: ArchivedReview | ArchivedDoc }>(
  res: T,
  board: string,
) => ({ ...res, manifest: forLead(res.manifest, board) });

/** The long-lived collaborators these routes need. */
export interface ArchiveRoutesContext {
  /** Doc store — the archive and unarchive verbs live on them. */
  docStore: DocStore;
  /** The board store — which boards link a review, and where it goes back. */
  taskStore: TaskStore;
  /** The ydoc projection, refreshed by hand after an unarchive re-attaches. */
  taskProjection: TaskProjection;
  /** The data dir — `_archive/` and its manifests hang off it. */
  dataDir: string;

  /** JSON response helper — status plus body, no CORS (the per-request
   *  wrapper in createServer adds that, because it knows the Origin). */
  j: (status: number, body: unknown) => Response;
  /** Parse a request body, answering null rather than throwing. */
  safeJson: (req: Request) => Promise<Record<string, unknown> | null>;

  /** Take a doc or review off every board holding it, so an archived row is
   *  not left as a dead end. */
  unlinkFromEveryBoardWorkspace: (attachmentId: string) => void;
  /** A doc's own id, whichever spelling it was addressed by. */
  canonicalDocId: (addressed: string) => string;
}

/** What only this request knows. */
export interface ArchiveRouteRequest {
  /**
   * The board this canonical path named, and the remainder under it —
   * resolved once by `middleware/workspace-scope.ts`. `undefined` when the
   * path is not under `/workspaces/<id>/…`; a resource route matches through
   * `matchRest`, so with no scope it has no remainder to match.
   */
  scope?: WorkspaceScope<BoardWorkspace>;
  req: Request;
  pathname: string;
  url: URL;
  /** The share target this request resolved to, or null for a member. */
  visitor: ShareTarget | null;
  /** The board this request is that board's lead on, or null/absent. */
  leadBoard?: string | null;
  /** The agent a board token proved, or null/absent. */
  boardAgent?: { agentId: string } | null;
}

/**
 * Build the archive family once per server.
 *
 * Returns the handler AND `deleteReview`, which the board-delete route two
 * positions further down still calls — it used to be a closure in the request
 * scope both reached, and this is the same reference reached the same way.
 */
export function createArchiveRoutes(ctx: ArchiveRoutesContext): {
  deleteReview: (setId: string, force: boolean, purge: boolean) => Response;
  handleArchiveRoutes: (rq: ArchiveRouteRequest) => Promise<Response | undefined>;
} {
  const {
    docStore,
    taskStore,
    taskProjection,
    dataDir,
    j,
    safeJson,
    unlinkFromEveryBoardWorkspace,
    canonicalDocId,
  } = ctx;
  /** Boards that link this review, so an archive can put them back. */
  const boardsLinking = (attachmentId: string): string[] =>
    taskStore
      .listWorkspaces()
      .filter((w) => w.docIds?.includes(attachmentId))
      .map((w) => w.id);
  /** Boards that link a MEMBER of this review on its own, by member. */
  const memberBoards = (setId: string): Record<string, string[]> => {
    const out: Record<string, string[]> = {};
    for (const meta of docStore.list()) {
      if (attachmentIdOf(meta) !== setId || meta.docId === setId) continue;
      const boards = boardsLinking(meta.docId);
      if (boards.length > 0) out[meta.docId] = boards;
    }
    return out;
  };
  /**
   * Retire a review WITHOUT destroying it: its members' `.ydoc` files
   * move to `data/_archive/`, out of the top level `hydrateFromDisk`
   * reads and into the directory `activity-backfill` scans. Open threads
   * do not block it — a review is usually retired precisely because the
   * threads it still shows have stopped mattering.
   */
  const archiveReview = (
    setId: string,
    by: string,
    reason: string | undefined,
    /** Set when a board's lead asked from off this machine: the answer then
     *  names that board alone and no folder. */
    leadBoard?: string,
  ): Response => {
    // Read the member links BEFORE the archive: the members leave
    // `docStore.list()` the moment it commits, and after that there is
    // nothing left to ask which boards were pointing at them.
    const memberWorkspaces = memberBoards(setId);
    const res = docStore.workspaces.archiveReview(setId, {
      archivedBy: by,
      ...(reason !== undefined ? { reason } : {}),
      linkedWorkspaces: boardsLinking(setId),
      ...(Object.keys(memberWorkspaces).length > 0 ? { memberWorkspaces } : {}),
    });
    if (!res.ok) return j(res.error === 'not-found' ? 404 : 409, res);
    // A board row pointing at a review that no longer loads is a dead
    // end, so archiving takes the row too — and the manifest remembers
    // which boards, so unarchiving puts it back rather than orphaning it.
    unlinkFromEveryBoardWorkspace(setId);
    // The same reasoning one level down. A MEMBER filed onto a board on its
    // own is not covered by the set's row, and its `.ydoc` went to `_archive`
    // with the rest — so the row it left behind addressed a doc the server
    // would not serve. See review-archive-member-links.test.ts.
    for (const docId of Object.keys(memberWorkspaces)) unlinkFromEveryBoardWorkspace(docId);
    return j(200, leadBoard === undefined ? res : answerForLead(res, leadBoard));
  };
  // Delete a REVIEW as one unit (all-or-nothing open-thread guardrail;
  // ?force=true to override). Member SOURCE files are left untouched,
  // same as DELETE /api/docs/:id.
  //
  // SOFT BY DEFAULT since 0.1.92. The guardrail and the response shape
  // are unchanged — what changed is what happens to the files once it
  // commits: they are archived, not purged. The old payload still works
  // and still means "retire this review"; `?purge=true` is the way to
  // ask for the destructive half, and asking is the point. The project
  // rule is that the `.ydoc` is the durable record the Weekly Review
  // analyses are rebuilt from, so purging is a decision, never a default.
  const deleteReview = (setId: string, force: boolean, purge: boolean): Response => {
    if (!purge) {
      // Apply the SAME open-thread guardrail before archiving, so a
      // caller that passed no `force` gets the refusal it has always
      // got rather than a surprise retirement.
      if (!force) {
        const blocked = docStore
          .list()
          .filter((m) => attachmentIdOf(m) === setId)
          .map((m) => ({
            docId: m.docId,
            openThreads: docStore.peekThreads(m.docId, { status: 'open' }).length,
          }))
          .filter((f) => f.openThreads > 0);
        if (blocked.length > 0) {
          return j(409, { ok: false, error: 'has-open-threads', files: blocked });
        }
      }
      return archiveReview(setId, 'delete_attachment_set', undefined);
    }
    const res = docStore.deleteWorkspace(setId, { force });
    if (res.ok) {
      // The review was one row on a board; deleting it must take the
      // row with it, the same way a deleted doc does.
      unlinkFromEveryBoardWorkspace(setId);
      return j(200, res);
    }
    return j(res.error === 'has-open-threads' ? 409 : 404, res);
  };
  const handleArchiveRoutes = async (rq: ArchiveRouteRequest): Promise<Response | undefined> => {
    const { req, url, scope, visitor } = rq;
    const board = scope?.workspaceId;
    const outsider = isOutsider(visitor, rq.leadBoard, board);
    /** Who the record names: a lead is the agent its token proves, whatever
     *  name its body gives. */
    const by = (author: { name?: string } | undefined): string =>
      (visitor && rq.boardAgent?.agentId) || (author?.name ?? 'unknown');
    // Everything currently parked in `data/_archive/` with a manifest.
    // Read-only, and the answer to "what can I bring back".
    //
    // Both kinds, under separate keys. `docs` is ADDITIVE: an older bundle
    // reading `archived` still gets reviews and only reviews, so nothing
    // it already reads changes meaning — which is the rule for this
    // server's REST routes, where the caller is a plugin nobody can
    // restart. Keys rather than one merged list with a discriminator,
    // because the two manifests genuinely differ (a review has `docIds`
    // and a `root`; a doc is one id) and a caller almost always wants one
    // kind or the other.
    //
    // `GET /workspaces/<ws>/attachments?archived=true`, and the query string is
    // load-bearing rather than decoration: `attachments` is a collection, and
    // `archived` was a WORD standing where a review id goes. Left as a path
    // segment it would have been the one member of that collection nothing
    // could tell from an id — the exact ambiguity the collection table's verb
    // list exists to make a decision instead of an accident.
    //
    // Scoped to the board that asked. The archive is a directory of manifests
    // for the whole server, and each manifest remembers the boards its review
    // was on; answering the unfiltered list under one board's path would name
    // every other board's finished work to whoever opened this one.
    if (
      restIs(scope, 'attachments') &&
      req.method === 'GET' &&
      url.searchParams.get('archived') === 'true'
    ) {
      if (outsider) return j(403, { error: 'not available to share visitors' });
      const onThisBoard = <T extends { linkedWorkspaces: string[] }>(m: T): boolean =>
        board !== undefined && m.linkedWorkspaces.includes(board);
      const archived = listArchivedReviews(dataDir).filter(onThisBoard);
      const docs = listArchivedDocs(dataDir).filter(onThisBoard);
      return j(200, {
        archived: visitor ? archived.map((m) => forLead(m, board ?? '')) : archived,
        docs: visitor ? docs.map((m) => forLead(m, board ?? '')) : docs,
      });
    }
    const reviewArchiveMatch = matchRest(scope, /^attachments\/([^/]+)\/archive$/);
    if (reviewArchiveMatch && req.method === 'POST') {
      if (outsider) return j(403, { error: 'not available to share visitors' });
      const setId = decodeURIComponent(reviewArchiveMatch[1] ?? '');
      const body = sent<ArchiveSetBody>(await safeJson(req));
      const author = body?.author as { name?: string } | undefined;
      const reason = typeof body?.reason === 'string' ? (body.reason as string) : undefined;
      if (visitor && !onlyOn(board, boardsLinking(setId), memberBoards(setId)))
        return j(409, ON_ANOTHER_BOARD);
      return archiveReview(setId, by(author), reason, visitor ? board : undefined);
    }
    const reviewUnarchiveMatch = matchRest(scope, /^attachments\/([^/]+)\/unarchive$/);
    if (reviewUnarchiveMatch && req.method === 'POST') {
      if (outsider) return j(403, { error: 'not available to share visitors' });
      const setId = decodeURIComponent(reviewUnarchiveMatch[1] ?? '');
      const body = sent<ArchiveSetBody>(await safeJson(req));
      const author = body?.author as { name?: string } | undefined;
      if (visitor) {
        const was = readArchiveManifest(dataDir, setId);
        if (was && !onlyOn(board, was.linkedWorkspaces, was.memberWorkspaces))
          return j(409, ON_ANOTHER_BOARD);
      }
      const res = docStore.workspaces.unarchiveReview(setId, {
        archivedBy: by(author),
      });
      if (!res.ok) return j(res.error === 'not-found' ? 404 : 409, res);
      // Put the review back on every board it was on when it was archived,
      // and each individually-filed member back on the boards that had it —
      // which is the whole reason the manifest carries them per member rather
      // than pooled: pooling would file every member onto every board.
      for (const workspaceId of res.manifest.linkedWorkspaces) {
        if (taskStore.attachDoc(workspaceId, setId).ok) taskProjection.ensureWorkspace(workspaceId);
      }
      for (const [docId, boards] of Object.entries(res.manifest.memberWorkspaces ?? {})) {
        for (const workspaceId of boards) {
          if (taskStore.attachDoc(workspaceId, docId).ok) {
            taskProjection.ensureWorkspace(workspaceId);
          }
        }
      }
      return j(200, visitor && board ? answerForLead(res, board) : res);
    }
    // The same pair for ONE free-standing doc. They sit HERE rather than in
    // the `/api/docs/:id/...` block below because that block opens with
    // `docStore.get(docId)` and 404s without a doc — which is precisely the
    // state an archived doc is in, so an unarchive route inside it could
    // never be reached.
    const docArchiveMatch = matchRest(scope, /^docs\/([^/]+)\/archive$/);
    if (docArchiveMatch && req.method === 'POST') {
      if (outsider) return j(403, { error: 'not available to share visitors' });
      const docId = canonicalDocId(decodeURIComponent(docArchiveMatch[1] ?? ''));
      const body = sent<ArchiveDocBody>(await safeJson(req));
      const author = body?.author as { name?: string } | undefined;
      const reason = typeof body?.reason === 'string' ? (body.reason as string) : undefined;
      if (visitor && !onlyOn(board, boardsLinking(docId))) return j(409, ON_ANOTHER_BOARD);
      const res = docStore.workspaces.archiveDoc(docId, {
        archivedBy: by(author),
        ...(reason !== undefined ? { reason } : {}),
        linkedWorkspaces: boardsLinking(docId),
      });
      if (!res.ok) return j(res.error === 'not-found' ? 404 : 409, res);
      // A board row pointing at a doc that no longer loads is a dead end,
      // so archiving takes the row too — and the manifest remembers which
      // boards, so unarchiving puts it back rather than orphaning it.
      unlinkFromEveryBoardWorkspace(docId);
      return j(200, visitor && board ? answerForLead(res, board) : res);
    }
    const docUnarchiveMatch = matchRest(scope, /^docs\/([^/]+)\/unarchive$/);
    if (docUnarchiveMatch && req.method === 'POST') {
      if (outsider) return j(403, { error: 'not available to share visitors' });
      // Deliberately NOT canonicalized: an archived doc has no doc, so
      // there is nothing for an alias to resolve against. The canonical
      // id is what `list_archived_attachments` hands back, which is where a
      // caller gets one. Asserted in doc-id-routes.test.ts so the
      // asymmetry is a decision on the record rather than a surprise.
      const docId = decodeURIComponent(docUnarchiveMatch[1] ?? '');
      const body = sent<ArchiveDocBody>(await safeJson(req));
      const author = body?.author as { name?: string } | undefined;
      if (visitor) {
        const was = readDocArchiveManifest(dataDir, docId);
        if (was && !onlyOn(board, was.linkedWorkspaces)) return j(409, ON_ANOTHER_BOARD);
      }
      const res = docStore.workspaces.unarchiveDoc(docId, {
        archivedBy: by(author),
      });
      if (!res.ok) return j(res.error === 'not-found' ? 404 : 409, res);
      for (const workspaceId of res.manifest.linkedWorkspaces) {
        if (taskStore.attachDoc(workspaceId, docId).ok) taskProjection.ensureWorkspace(workspaceId);
      }
      return j(200, visitor && board ? answerForLead(res, board) : res);
    }
    const reviewDeleteMatch = matchRest(scope, REVIEW_DELETE);
    if (reviewDeleteMatch && req.method === 'DELETE') {
      // Review-only, and that is the point of the separate verb: a BOARD
      // id here answers not-found rather than being destroyed by a call
      // that meant to clean up a diff review.
      return deleteReview(
        decodeURIComponent(reviewDeleteMatch[1] ?? ''),
        url.searchParams.get('force') === 'true',
        url.searchParams.get('purge') === 'true',
      );
    }
    return undefined;
  };

  return { deleteReview, handleArchiveRoutes };
}
