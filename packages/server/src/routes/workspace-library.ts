import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { User } from '@claude-workspaces/core';
import { refuseHeldCopies } from '../doc-copies.ts';
import { makeDocKey, parseDocKey } from '../doc-key.ts';
import { heldDrives } from '../held-drives.ts';
import { liveFolders } from '../library-folders.ts';
import { starsFor } from '../library-stars.ts';
import { personKeyOf, viewsFor } from '../library-views.ts';
import { buildLibrary, createMarkdownLister, openableFiles, projectRepoKey } from '../library.ts';
import { type ShareTarget, isLoopbackAddress } from '../middleware/host-guard.ts';
import { type WorkspaceScope, restIs } from '../middleware/workspace-scope.ts';
import { isWithinRoot } from '../safe-path.ts';
import type { RunOutputSource } from '../task-run-output.ts';
import type { BoardWorkspace } from '../tasks.ts';
import {
  type LibraryRoutesContext,
  listedSources,
  sourcesFor,
  visitorSources,
} from './library-routes-context.ts';

export type { LibraryRoutesContext } from './library-routes-context.ts';

/**
 * The board's Library over HTTP: the list behind the Library page, and the
 * one verb that opens a project file nobody has bound yet.
 *
 *   GET  /workspaces/<id>/library/items — meetings and files, newest first
 *   POST /workspaces/<id>/library/open  — `{ path }` → `{ docId, href }`
 *
 * The list is on `shareScopeAllows`, and a share visitor's list is a
 * different build: only what is FILED on the board — its docs, mocks, apps
 * and meetings, each opening at an address on the board — with no project,
 * no repo file nobody filed and no mount, because those name files on this
 * machine rather than content on the board (`visitorSources`). Before this, a
 * member who opened the Library tab was refused its data and read "The
 * library could not load". `open` is not on the allowlist and refuses a share
 * visitor itself as well: it binds a file on this machine.
 *
 * **What `open` may bind.** A page may not name a host path — binding is an
 * agent action for exactly that reason (`browserCannotBindBody`). This verb
 * takes a path RELATIVE to a root the server chose, and binds it only when the
 * server's own Library listing for this board offers it: a markdown file that
 * `git ls-files --cached --others --exclude-standard` lists, or a markdown file
 * in the project's mounts. Anything else is `not-listed`, whether or not it
 * exists, because whether a hidden file exists is itself what must not be told.
 * A symlink inside the root that points outside it is refused after the
 * lexical check, the way `openContextFile` refuses one.
 *
 * A path the listing found through a MOUNT resolves through that mount
 * (`resolveFile`), never by joining it to the project root: a mount records
 * the checkout its bytes came from, which may be a worktree the root is not,
 * and the same relative path in the other checkout is a different file.
 */

export interface LibraryRouteRequest {
  scope?: WorkspaceScope<BoardWorkspace>;
  req: Request;
  visitor: ShareTarget | null;
  /** The board this request is that board's lead on, or null/absent. */
  leadBoard?: string | null;
  /** The request's author: a proven session outranks the claim it is handed. */
  authorFor?: (claimed: unknown) => User | undefined;
}

/**
 * The person whose Recently Viewed list a request reads. A signed-in
 * session decides it; without one, the `viewer` the page names — the same
 * id its views were recorded under. Share visitors read none.
 */
export function viewerOf(rq: LibraryRouteRequest): string | null {
  if (rq.visitor || !rq.authorFor) return null;
  const id = new URL(rq.req.url).searchParams.get('viewer');
  const claimed = id ? { id, name: id, kind: 'known' } : undefined;
  return personKeyOf(rq.authorFor(claimed));
}

/** A relative path longer than this is not one a repo listing produced. */
const MAX_PATH_CHARS = 1024;

/** Answers the two routes above, or `undefined` when the path is neither. */
export async function handleLibraryRoutes(
  ctx: LibraryRoutesContext,
  rq: LibraryRouteRequest,
): Promise<Response | undefined> {
  const { scope, req, visitor } = rq;
  const { j } = ctx;
  const items = restIs(scope, 'library/items');
  const open = restIs(scope, 'library/open');
  if (!scope || (!items && !open)) return undefined;
  if (items && req.method === 'GET') {
    const onBox = !visitor && isOnBox(ctx, req);
    const src = await listedSources(ctx, scope, onBox, { project: !visitor });
    const payload = buildLibrary(visitor ? visitorSources(src) : src);
    const onBoard = new Set(scope.board.docIds);
    const viewer = viewerOf(rq);
    const viewed = viewsFor(scope.board, viewer, (id) => onBoard.has(id));
    const folders = new Set(liveFolders(scope.board).map((f) => f.id));
    const starred = starsFor(scope.board, viewer, (s) =>
      s.kind === 'doc' ? onBoard.has(s.id) : folders.has(s.id),
    );
    return j(200, {
      ...payload,
      ...(viewed.length ? { viewed } : {}),
      ...(starred.length ? { starred } : {}),
    });
  }
  if (visitor) return j(403, { error: 'the library is not available to share visitors' });
  if (open && req.method === 'POST') return openFile(ctx, scope, req);
  return j(405, { error: 'method not allowed' });
}

/** Did this request come from this machine, unproxied? */
function isOnBox(ctx: LibraryRoutesContext, req: Request): boolean {
  if (req.headers.has('cf-ray')) return false;
  return isLoopbackAddress(ctx.requestAddress(req));
}

/**
 * Bind a listed project file and file it on this board, then answer the page
 * it opens at. A file some doc already holds — on this board or another — is
 * that doc: the repo registry keys a document by repo and path, so opening it
 * here reuses its threads rather than minting a second copy beside them.
 */
async function openFile(
  ctx: LibraryRoutesContext,
  scope: WorkspaceScope<BoardWorkspace>,
  req: Request,
): Promise<Response> {
  const { docStore, taskStore, taskProjection, j } = ctx;
  const body = await ctx.safeJson(req);
  const relPath = body?.path;
  if (typeof relPath !== 'string' || relPath === '' || relPath.length > MAX_PATH_CHARS) {
    return j(400, { error: 'path required' });
  }
  const src = await listedSources(ctx, scope, isOnBox(ctx, req), { rows: false });
  const repoKey = projectRepoKey(src.docs, src.docKeyOf);
  const root = repoKey ? src.projectRoot(repoKey) : null;
  if (!repoKey || !root) return j(404, { error: 'not-listed' });
  // The file is open at `docId`: that is a reader's open, then its page.
  const opened = (docId: string): Response => {
    ctx.onOpened?.(scope.workspaceId, relPath);
    const href = `/workspaces/${encodeURIComponent(scope.workspaceId)}/docs/${encodeURIComponent(docId)}`;
    return j(200, { docId, href });
  };
  // A file this board already holds opens at its doc. The listing stops
  // offering a path once it is bound, so a link written before the bind — a
  // run-output item's, or a second tap — would otherwise go dead. Nothing is
  // told that the board's own Files list does not already show.
  const onBoard = heldOnBoard(ctx, scope.board, repoKey, relPath);
  if (onBoard) return opened(onBoard);
  // The listing is the rule: the path opens only if this board's Library
  // offers it, which is what keeps an ignored or hidden file shut.
  const offered = openableFiles(src);
  if (!offered.has(relPath)) return j(404, { error: 'not-listed' });
  const fileId = offered.get(relPath) ?? null;
  let abs: string;
  if (fileId) {
    // Through the mount, so the bytes come from the checkout the mount
    // recorded. `resolveFile` re-checks the whole address — recorded, live
    // mount, servable spelling, and inside that mount after symlinks.
    const resolved = ctx.mounts.resolveFile(fileId);
    if (!resolved || resolved.repoKey !== repoKey || resolved.file.relPath !== relPath) {
      return j(404, { error: 'not-listed' });
    }
    abs = resolved.abs;
  } else {
    abs = join(root, relPath);
    if (!isWithinRoot(root, abs)) return j(400, { error: 'bad-path' });
  }

  const fileHere = (docId: string): void => {
    if (scope.board.docIds.includes(docId)) return;
    taskStore.attachDoc(scope.workspaceId, docId);
    taskProjection.ensureWorkspace(scope.workspaceId);
    ctx.unfileFromDefault(docId, scope.workspaceId);
  };

  // Already a doc (filed on another board): link it here and open it. Its
  // binding is that doc's own business — re-binding it from a page view would
  // repoint a live doc somebody else is working in.
  const held = docStore.repos.docIdFor(makeDocKey(repoKey, relPath));
  if (held && docStore.get(held)) {
    fileHere(held);
    return opened(held);
  }
  heldDrives.refuse(abs);
  refuseHeldCopies(docStore.repos, abs);
  // A fresh random name, never a readable one: `createForCaller` REPOINTS a
  // doc its name already resolves to, so a name like the file's could land
  // this bind on some unrelated doc that happened to be called that.
  const created = docStore.createForCaller(`library-${randomUUID()}`, {
    type: 'markdown',
    sourceUrl: abs,
  });
  if (!created.ok) return j(400, { error: created.error });
  const docId = created.doc.docId;
  // Filed BEFORE the attach, as the create route does: a failed attach must
  // not leave the one doc this verb made stranded off every board.
  fileHere(docId);
  let sourceUrl = abs;
  const verdict = docStore.resolveLiveCopy(docId, { withGitStatus: true });
  if (!verdict.ok && verdict.error === 'ambiguous-copy') {
    return j(409, { error: 'ambiguous-copy', docId });
  }
  if (verdict.ok && verdict.live) {
    sourceUrl = verdict.live;
    docStore.noteBoundCopy(docId, verdict.live);
  }
  const attached = await docStore.attachFileAsync(docId, sourceUrl);
  if (!attached.ok) return j(409, { error: 'attach_failed', docId });
  return opened(docId);
}

/** The doc of this board that holds the project file at `relPath`, if any. */
function heldOnBoard(
  ctx: Pick<LibraryRoutesContext, 'docStore'>,
  board: BoardWorkspace,
  repoKey: string,
  relPath: string,
): string | undefined {
  const held = ctx.docStore.repos.docIdFor(makeDocKey(repoKey, relPath));
  return held !== undefined && board.docIds.includes(held) ? held : undefined;
}

/**
 * The Library's listing as the scheduler reads it, for a run's output
 * (`task-run-output.ts`): the project's markdown files with their mtimes,
 * the ones this board would offer to open and the ones its docs hold, and
 * which project file a doc of the board holds. Read as a member on the box
 * sees it, because the item lands on the board's own queue — except that a local-only
 * project's files, and a local-only mount's, are never offered, so their
 * names never reach an item a share visitor can read. It walks the project afresh rather than reading the
 * page's short-lived cache: a scan taken just before a late write would hide
 * that file, and a run is looked at only once.
 */
export function libraryRunOutputSource(
  ctx: LibraryRoutesContext,
  boardOf: (workspaceId: string) => BoardWorkspace | undefined,
): RunOutputSource & {
  /** The project file a doc of this board holds, for its page's open. */
  fileOf(workspaceId: string, docId: string): string | undefined;
} {
  const scopeOf = (workspaceId: string) => {
    const board = boardOf(workspaceId);
    return board ? { workspaceId, board } : undefined;
  };
  return {
    files: (workspaceId) => {
      const scope = scopeOf(workspaceId);
      if (!scope) return null;
      const src = sourcesFor(ctx, scope, false, createMarkdownLister());
      const repoKey = projectRepoKey(src.docs, src.docKeyOf);
      if (!repoKey || !src.projectRoot(repoKey)) return null;
      const byPath = new Map<string, number | undefined>();
      for (const meta of src.docs) {
        const key = parseDocKey(src.docKeyOf(meta.docId) ?? '');
        if (key?.repoKey === repoKey && key.relPath.toLowerCase().endsWith('.md')) {
          byPath.set(key.relPath, src.fileMtime(meta.docId));
        }
      }
      for (const f of buildLibrary(src).files) if (f.open !== undefined) byPath.set(f.open, f.at);
      return [...byPath].map(([relPath, at]) => ({ relPath, ...(at !== undefined ? { at } : {}) }));
    },
    fileOf: (workspaceId, docId) => {
      const scope = scopeOf(workspaceId);
      if (!scope || !scope.board.docIds.includes(docId)) return undefined;
      const src = sourcesFor(ctx, scope, false);
      const repoKey = projectRepoKey(src.docs, src.docKeyOf);
      const key = parseDocKey(src.docKeyOf(docId) ?? '');
      return repoKey !== null && key?.repoKey === repoKey ? key.relPath : undefined;
    },
  };
}
