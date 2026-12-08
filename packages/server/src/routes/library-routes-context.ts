/**
 * The Library family's shared vocabulary: the context its routes run in, and
 * what a board's Library is built from (`sourcesFor`). `listedSources` is the
 * one the page reads through, and does every slow read before the build:
 * the project's git listing, the walk of its mounts and each doc's stat and
 * meeting index, each with the event loop free between slices. On 10 Nov a
 * cold `library/items` read on prod's largest board held the loop ~24s, most
 * of it a synchronous walk of the project's mounted folders.
 */
import { realpathSync } from 'node:fs';
import type { DocStore } from '../doc-store.ts';
import { mapSliced } from '../fs-scan-contained.ts';
import { plainGitCannotRead } from '../git-provenance.ts';
import { bornForRecord } from '../library-lister.ts';
import { diffReviewsOn, setRow } from '../library-sets.ts';
import {
  type LibrarySources,
  type MarkdownLister,
  type ProjectFile,
  projectName,
  projectRepoKey,
} from '../library.ts';
import { listMeetings } from '../meetings.ts';
import type { WorkspaceScope } from '../middleware/workspace-scope.ts';
import type { MountListing, MountStore } from '../mount-store.ts';
import { boundFiles } from '../slow-fs.ts';
import type { TaskProjection } from '../task-projection.ts';
import type { BoardWorkspace, TaskStore } from '../tasks.ts';

export interface LibraryRoutesContext {
  docStore: DocStore;
  taskStore: TaskStore;
  taskProjection: TaskProjection;
  mounts: MountStore;
  dataDir: string;
  j: (status: number, body: unknown) => Response;
  safeJson: (req: Request) => Promise<Record<string, unknown> | null>;
  /** Take a doc filed here out of the default holding board. */
  unfileFromDefault: (attachmentId: string, keptBoardWorkspaceId: string) => void;
  /** The project's markdown files — cached, see `createMarkdownLister`. */
  markdownFiles: MarkdownLister;
  /** The request's SOCKET address, never a header. */
  requestAddress: (req: Request) => string | undefined;
  /** Whether an attachment set keeps its files on this machine
   *  (`attachment-privacy.ts`). Absent reads every set as shareable, which is
   *  what a set was before sets had a privacy. */
  isLocalOnlySet?: (setId: string | undefined) => boolean;
  /** A reader opened this project file here (`noteOutputOpened`). */
  onOpened?: (workspaceId: string, relPath: string) => void;
}

/**
 * Is `relPath` inside the mounted folder `dir`?
 *
 * Both are repo-relative and POSIX. The empty string is the repo root, which
 * every path is inside. The separator is required, so `docs/riverbend-notes`
 * is not inside `docs/riverbend`.
 */
function under(relPath: string, dir: string): boolean {
  return dir === '' || relPath === dir || relPath.startsWith(`${dir}/`);
}

/** Mounted files past this many are not offered — the page lists, it does not index. */
const MAX_MOUNTED_FILES = 1000;

/**
 * A share visitor's Library: the board's own filed content and nothing that
 * names the machine. No project root means no project path, no repo listing
 * and no file to bind; no mounts and no `placing` means no folder names and
 * no storage phrases. Every row left opens at an address on the board, which
 * the membership gate judges again when it is opened.
 */
export function visitorSources(src: LibrarySources): LibrarySources {
  const { placing: _placing, ...rest } = src;
  return { ...rest, projectRoot: () => null, markdownFiles: () => [], mountedFiles: () => [] };
}

/** `sourcesFor`, its slow reads done first with the event loop free: the
 *  project's git listing (`ready`) and its mounts' walk (`listingReady`) — a
 *  walk in the request held prod 24s on 10 Nov — then each doc's file stat and
 *  meeting index in slices. A share visitor's list names no project file, so
 *  `project: false` lists none; `library/open` draws no rows, so `rows: false`
 *  skips the per-doc pass. */
export async function listedSources(
  ctx: LibraryRoutesContext,
  scope: Pick<WorkspaceScope<BoardWorkspace>, 'workspaceId' | 'board'>,
  onBox: boolean,
  { project = true, rows = true }: { project?: boolean; rows?: boolean } = {},
): Promise<LibrarySources> {
  const listed = new Map<string, readonly ProjectFile[]>();
  const walked = new Map<string, MountListing>();
  const lister = (root: string) => listed.get(root) ?? ctx.markdownFiles(root);
  const src = sourcesFor(
    ctx,
    scope,
    onBox,
    lister,
    (k) => walked.get(k) ?? ctx.mounts.reconcile(k),
  );
  const repoKey = projectRepoKey(src.docs, src.docKeyOf);
  const root = repoKey === null || !project ? null : src.projectRoot(repoKey);
  if (repoKey !== null && root !== null) {
    if (ctx.markdownFiles.ready) listed.set(root, await ctx.markdownFiles.ready(root));
    walked.set(repoKey, await ctx.mounts.listingReady(repoKey));
  }
  // Read once each here, in slices; `buildLibrary` reads the memo.
  if (rows) {
    await mapSliced(src.docs, (meta) => {
      src.fileMtime(meta.docId);
      src.lastMeeting(meta.docId);
      src.bornHere?.(meta);
      return null;
    });
  }
  return src;
}

/** What the Library of this board is built from, as seen on the box or off it. */
export function sourcesFor(
  ctx: LibraryRoutesContext,
  scope: Pick<WorkspaceScope<BoardWorkspace>, 'workspaceId' | 'board'>,
  onBox: boolean,
  /** The lister to read the project's markdown with. Defaults to the page's
   *  short-lived cache; the run-output reader passes a fresh one. It is taken
   *  HERE rather than swapped onto the result, because the hidden-folder
   *  filter below wraps whichever lister is used — a caller that replaced the
   *  wrapped function afterwards would have unwrapped the filter with it. */
  lister: (root: string) => readonly ProjectFile[] = ctx.markdownFiles,
  /** What the project's mounts hold; `listedSources` passes a walked one. */
  mountListing: (repoKey: string) => MountListing = (k) => ctx.mounts.reconcile(k),
): LibrarySources {
  const { docStore, mounts, dataDir } = ctx;
  const ids = new Set(scope.board.docIds);
  // A file of a local-only attachment set is not listed off the box: its
  // name is the first thing that would leave, the same rule `hidden` below
  // applies to a local-only project.
  const setHidden = (m: { setId?: string; workspaceId?: string }): boolean =>
    !onBox && (ctx.isLocalOnlySet?.(m.setId ?? m.workspaceId) ?? false);
  const all = docStore.list();
  const docs = all.filter((m) => ids.has(m.docId) && !setHidden(m));
  const boundPaths = new Map(docs.map((m) => [m.docId, m.sourceUrl]));
  // One stat, one meeting read and one birth check per doc per load.
  const statOf = memo((docId) => statBound(boundPaths.get(docId)));
  const metaOf = new Map(docs.map((m) => [m.docId, m]));
  const bornOf = memo((docId) => {
    const meta = metaOf.get(docId);
    if (meta?.seededFromFile !== true || meta.seededFromFileBy !== undefined) return false;
    if (meta.sourceUrl === undefined) return false;
    const st = statOf(docId);
    if (!st || !bornForRecord(meta.createdAt, st.birthtimeMs, st.mtimeMs)) return false;
    return plainGitCannotRead(meta.sourceUrl);
  });
  // A local-only project's files must not leave the machine, and their NAMES
  // are the first thing that would: off the box, such a project lists only
  // the docs already filed on the board, exactly as `/mounts/<id>` refuses
  // its bytes.
  const hidden = (repoKey: string): boolean => mounts.privacyOf(repoKey) === 'local-only' && !onBox;
  // The same rule one folder at a time. A project may be open while one of
  // its mounts is not, and off the box that mount's files are not listed and
  // its folder is not named — the listing is where a name would leave the
  // machine first, and `openableFiles` is built from it, so a path that is
  // not offered is a path `library/open` refuses to bind.
  const mountHidden = (repoKey: string, mountId: string): boolean =>
    mounts.mountPrivacyOf(repoKey, mountId) === 'local-only' && !onBox;
  const projectKey = projectRepoKey(docs, (docId) => docStore.repos.primaryKeyFor(docId));
  const hiddenFolders = projectKey
    ? mounts.registry
        .liveMounts(projectKey)
        .filter((m) => mountHidden(projectKey, m.mountId))
        .map((m) => m.relPath)
    : [];
  return {
    workspaceId: scope.workspaceId,
    folders: scope.board,
    docs,
    sets: diffReviewsOn(all, (setId) => ids.has(setId) && !setHidden({ setId })).map((s) =>
      setRow(scope.workspaceId, s),
    ),
    docKeyOf: (docId) => docStore.repos.primaryKeyFor(docId),
    lastMeeting: memo((docId) => {
      let latest: { startedAt: number; endedAt: number | null } | undefined;
      for (const m of listMeetings(dataDir, docId)) {
        if (latest === undefined || m.startedAt > latest.startedAt) {
          latest = { startedAt: m.startedAt, endedAt: m.endedAt };
        }
      }
      return latest;
    }),
    // Read off the metas already in hand, never `docStore.get`: hydrating
    // every doc on the board to draw a list of them is the wrong price for a
    // page view.
    fileMtime: (docId) => statOf(docId)?.mtimeMs,
    // The backfill, until the doc's next bind settles it (`noteFirstFill`):
    // read only for a doc recorded as bound to an existing file before
    // `seededFromFileBy` existed, and git is asked only about one whose file
    // was born seconds before its record.
    bornHere: (meta) => bornOf(meta.docId),
    projectRoot: (repoKey) => (hidden(repoKey) ? null : mounts.rootFor(repoKey)),
    // The project's own git listing is a SECOND way a hidden folder's names
    // could leave: a markdown file under a local-only mount is listed by
    // `git ls-files` whether or not the mount offers it. So the same folders
    // are dropped here too, and the two sources agree.
    markdownFiles: (root) =>
      hiddenFolders.length === 0
        ? lister(root)
        : lister(root).filter((f) => !hiddenFolders.some((d) => under(f.relPath, d))),
    mountedFiles: (repoKey) =>
      mountListing(repoKey)
        .files.slice(0, MAX_MOUNTED_FILES)
        .filter((f) => !mountHidden(repoKey, f.mountId))
        .map((f) => ({ fileId: f.fileId, relPath: f.relPath, mtimeMs: f.mtimeMs })),
    // Where each doc lives. Folders are repo-relative and storage is a
    // phrase; the data dir is only compared against, never named.
    placing: {
      storageRoots: storageRootsOf(dataDir),
      meetingsFolder: projectKey ? mounts.meetingsOf(projectKey)?.relPath : undefined,
      mountFolders: projectKey
        ? mounts.registry
            .liveMounts(projectKey)
            .filter((m) => !mountHidden(projectKey, m.mountId))
            .map((m) => m.relPath)
        : [],
      projectNameOf: (repoKey) => {
        if (hidden(repoKey)) return null;
        const root = mounts.rootFor(repoKey);
        return root ? projectName(repoKey, root) : null;
      },
    },
  };
}

/** `read` once per key, the answer kept for this load. */
function memo<T>(read: (key: string) => T): (key: string) => T {
  const seen = new Map<string, T>();
  return (key) => {
    if (!seen.has(key)) seen.set(key, read(key));
    return seen.get(key) as T;
  };
}

/**
 * A bound path's stat, or undefined when there is no file there to read.
 *
 * `throwIfNoEntry` covers only ENOENT. A path whose parent turned into a file
 * (ENOTDIR), one a permission change put out of reach (EACCES), a symlink
 * loop — each still throws, and an unreadable file is the ordinary reason a
 * row has no time to show. Failing the whole page over one of them would
 * blank the Library instead. `statSync` never materializes a cloud-synced
 * file, so an online-only file costs a syscall rather than a download.
 */
interface BoundStat {
  mtimeMs: number;
  birthtimeMs: number;
}

function statBound(path: string | undefined): BoundStat | undefined {
  if (path === undefined || !path.startsWith('/')) return undefined;
  try {
    // Through the bound-file guard, which never stats a link for where it
    // points under a walled lead's project.
    const st = boundFiles.guards.statSync(path);
    return st.isFile() ? { mtimeMs: st.mtimeMs, birthtimeMs: st.birthtimeMs } : undefined;
  } catch {
    return undefined;
  }
}

/** The data dir as given and as the filesystem resolves it — a bound path may
 *  carry either spelling (`/var` against `/private/var` on macOS). */
function storageRootsOf(dataDir: string): string[] {
  try {
    const real = realpathSync(dataDir);
    return real === dataDir ? [dataDir] : [dataDir, real];
  } catch {
    return [dataDir];
  }
}
