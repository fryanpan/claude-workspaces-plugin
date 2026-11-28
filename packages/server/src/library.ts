import { homedir } from 'node:os';
import { basename, posix } from 'node:path';
import type { DocMeta } from '@claude-workspaces/core';
import { attachmentIdOf, isAttachmentMember } from '@claude-workspaces/core';
import { isReservedDocId } from './doc-ids.ts';
import { makeDocKey, parseDocKey } from './doc-key.ts';
import { type FolderState, type FolderView, folderOfDoc, liveFolders } from './library-folders.ts';
import { type ProjectFile, createdOnBoard } from './library-lister.ts';
import {
  type LibraryWhere,
  type Placed,
  type PlacingContext,
  placeAll,
  placedDoc,
} from './library-location.ts';

/**
 * A board's Library: the meetings and the files a person comes to the board to
 * open, newest first, each one tap from its page.
 *
 * The page answers "where is that doc?" without anybody knowing a repo path,
 * so the file list cannot stop at the docs somebody already bound: a file
 * nobody has opened yet is exactly the one a reader is hunting for (Bryan,
 * round 1 of the front-page mocks: "Every markdown file"). Three sources, one
 * list:
 *
 *   - the board's own docs — a meeting when it held one, a file otherwise;
 *   - every markdown file in the board's PROJECT repo that no doc of this
 *     board holds yet, which opens through `POST …/library/open`;
 *   - every other file in that project's mounted folders, which opens at its
 *     mount address.
 *
 * The project is the repo holding most of this board's docs. A board has no
 * repo field — it holds docs, and a doc knows its repo through its identity
 * key — so the answer is read off what the board is actually used for rather
 * than stored beside it, where it could drift.
 *
 * Everything here is a pure build over injected sources except the two
 * default readers at the bottom, so the rules can be tested without a server.
 */

export interface LibraryRow {
  /**
   * The title a person knows it by: a meeting's title, or — for anything in
   * the Files list that has a file — THE FILE'S NAME, bound or not.
   *
   * A file row is named by its file for one reason: a doc's title is the
   * first thing binding changes, so a row that switched to it read as though
   * the file had been renamed the moment somebody opened it. It never was —
   * nothing here writes to the filesystem — but a list whose labels move
   * under the reader is the same failure as one that did.
   */
  name: string;
  /**
   * Epoch ms — "Last Modified". A file: WHEN ITS BYTES LAST CHANGED ON DISK,
   * for every row of the list and not only the ones nobody has opened — the
   * column used to mix that with a doc's last activity, so two rows of the
   * same list answered two different questions. A meeting: its notes' file
   * the same way, or the doc's last activity when it has no file to read,
   * or when it started when neither is known.
   *
   * Absent for a file this server cannot stat: a doc bound to a path that
   * has gone, or to something that is not a file at all. The page says so
   * rather than substituting a clock it does have.
   */
  at?: number;
  /** Epoch ms — "Created": when the board made it (`createdOnBoard`). A
   *  meeting: when it started. Absent for anything the board did not make,
   *  a project file or a doc that only binds one; the page sorts it last. */
  created?: number;
  /** The key of the location this board doc lives in (`LibraryPayload.where`).
   *  Absent on a project file no doc holds. */
  place?: string;
  /** Where the row opens: a doc's page on this board, or a mounted file. */
  href?: string;
  /** A project markdown file with no doc on this board yet: its path from the
   *  repo root. `POST /workspaces/<id>/library/open` binds it and answers the
   *  page to go to. Never a host path — the server resolves it against a
   *  root it chose. */
  open?: string;
  /**
   * The folder a file row's project file sits in, from the repo root — `''`
   * at the root. Set exactly when the row is named by that file, so it says
   * nothing the name could not. The page groups a burst of generated files
   * under it rather than printing it on a row.
   */
  folder?: string;
  /** The board doc this row opens, so the page can file it in a folder. */
  docId?: string;
  /** The Library folder it is filed in (`library-folders.ts`); absent: none. */
  folderId?: string;
}

export interface LibraryProject {
  name: string;
  /** Where the project lives on the box, `~`-abbreviated. */
  path: string;
}

export interface LibraryPayload {
  project: LibraryProject | null;
  meetings: LibraryRow[];
  files: LibraryRow[];
  /** Where each kind of doc on this board really lives. Absent when the
   *  caller supplied no `placing`. */
  where?: LibraryWhere[];
  /** The board's live Library folders (`library-folders.ts`). */
  folders?: FolderView[];
  /** What the reading person opened here, newest first (`library-views.ts`).
   *  Added by the route, which knows who is asking. */
  viewed?: Array<{ docId: string; at: number }>;
  /** The reader's stars, newest first: board items and folders. */
  starred?: Array<{ kind: 'doc' | 'folder'; id: string; at: number }>;
}

export type { MarkdownLister, ProjectFile } from './library-lister.ts';
export { createMarkdownLister } from './library-lister.ts';

/** One file in the project's mounted folders. */
export interface MountedProjectFile extends ProjectFile {
  fileId: string;
}

export interface LibrarySources {
  workspaceId: string;
  /** The docs filed on this board. */
  docs: readonly DocMeta[];
  /** A doc's repo+path identity (`doc-key.ts`), when it has one. */
  docKeyOf: (docId: string) => string | undefined;
  /** The doc's most recent meeting, or undefined if it never held one. */
  lastMeeting: (docId: string) => { startedAt: number; endedAt: number | null } | undefined;
  /**
   * When the file this doc is bound to last changed on disk, or undefined
   * when there is no file here to read.
   *
   * The Files list's ONE clock. A doc's own `lastActivityAt` is a different
   * measurement — it moves for a comment, and not for a `git pull` that
   * rewrote the file — so a list built from both answered "modified" two
   * ways in one column.
   */
  fileMtime: (docId: string) => number | undefined;
  /** Its file was born for its record where git cannot tell (`bornForRecord`). */
  bornHere?: (meta: DocMeta) => boolean;
  /** What `where` is built from; absent, no `where` is built. */
  placing?: Omit<PlacingContext, 'projectRepoKey' | 'projectVisible'>;
  /** The checkout a project's files are read from, or null when none is left. */
  projectRoot: (repoKey: string) => string | null;
  /** The project's markdown files. */
  markdownFiles: (root: string) => readonly ProjectFile[];
  /** Every file in the project's mounted folders. */
  mountedFiles: (repoKey: string) => readonly MountedProjectFile[];
  /** The home directory, for abbreviating the project path. */
  home?: string;
  /** The board's folders; absent, no row is filed and no `folders` sent. */
  folders?: FolderState;
  /** The board's diff reviews, one row each (`library-sets.ts`). */
  sets?: readonly LibraryRow[];
}

const isMarkdownPath = (relPath: string): boolean => relPath.toLowerCase().endsWith('.md');

/** `a/b/c.md` → `a/b`; a file at the repo root → `''`. */
const folderOf = (relPath: string): string => {
  const dir = posix.dirname(relPath);
  return dir === '.' ? '' : dir;
};

/**
 * Most recent first; ties by name so the order is stable across loads. A row
 * whose clock could not be read sorts after every row that has one — it is
 * not "oldest", it is unknown, and putting it at the top would be a guess.
 */
function byRecency(a: LibraryRow, b: LibraryRow): number {
  if (a.at === undefined || b.at === undefined) {
    if (a.at !== b.at) return a.at === undefined ? 1 : -1;
    return a.name.localeCompare(b.name);
  }
  return b.at - a.at || a.name.localeCompare(b.name);
}

/**
 * The repo holding most of this board's docs, or null when none of them sits
 * in a repo. Ties go to the lexically first key so two loads cannot disagree.
 *
 * Counted over the docs the Library would LIST, so a review's members, a
 * folder bind's children and the task bodies cannot choose the project: a
 * diff review of some other repo puts dozens of docs on a board, and the
 * board's own handful would lose the vote to files nobody filed.
 */
export function projectRepoKey(
  docs: readonly DocMeta[],
  docKeyOf: (docId: string) => string | undefined,
): string | null {
  const counts = new Map<string, number>();
  for (const meta of docs) {
    if (attachmentIdOf(meta) || isReservedDocId(meta.docId)) continue;
    const key = docKeyOf(meta.docId);
    const repoKey = key ? parseDocKey(key)?.repoKey : undefined;
    if (repoKey) counts.set(repoKey, (counts.get(repoKey) ?? 0) + 1);
  }
  let best: string | null = null;
  let bestCount = 0;
  for (const [repoKey, n] of counts) {
    if (n > bestCount || (n === bestCount && best !== null && repoKey < best)) {
      best = repoKey;
      bestCount = n;
    }
  }
  return best;
}

/** `git:host/owner/name` → `name`; anything else → the checkout's folder. */
export function projectName(repoKey: string, root: string): string {
  if (repoKey.startsWith('git:')) {
    const last = repoKey
      .split('/')
      .pop()
      ?.replace(/\.git$/, '');
    if (last) return last;
  }
  return basename(root);
}

/** `/Users/x/dev/p` → `~/dev/p` when it sits under the home directory. */
export function abbreviateHome(path: string, home: string): string {
  if (home && (path === home || path.startsWith(`${home}/`))) return `~${path.slice(home.length)}`;
  return path;
}

/**
 * File names as a reader tells them apart. A bare `README.md` is ambiguous in
 * any repo with more than one, so a name that occurs twice in the list grows
 * folders in front of it — one segment at a time, until the label is that
 * file's alone — because a path on every row is the thing this page exists to
 * spare the reader. One segment is not always enough: `client/docs/README.md`
 * beside `server/docs/README.md` would leave both rows reading
 * `docs/README.md`, which is the ambiguity again with more words.
 *
 * One pass per folder level over only the paths still tied, so a load stays
 * linear: comparing every pair held the server for 2s at 6,500 rows.
 */
export function displayNames(relPaths: readonly string[]): Map<string, string> {
  const paths = [...new Set(relPaths)].map((rel) => ({
    rel,
    segs: rel.split('/').filter((s) => s && s !== '.'),
    label: '',
  }));
  let tied = paths;
  for (let depth = 1; tied.length > 0; depth += 1) {
    const counts = new Map<string, number>();
    for (const path of tied) {
      path.label = path.segs.slice(-depth).join('/');
      counts.set(path.label, (counts.get(path.label) ?? 0) + 1);
    }
    tied = tied.filter((path) => path.segs.length > depth && (counts.get(path.label) ?? 0) > 1);
  }
  return new Map(paths.map((path) => [path.rel, path.label]));
}

/** One project file the listing offers, with the mount it was found through
 *  when it came from one. */
type LooseFile = ProjectFile & { fileId?: string };

/**
 * Whether a doc belongs to an attachment set, whose own page lists it. Coach
 * setup used to write the Coach board's id in the set field of docs that
 * have no file path in a set; those are filed on the board, so they are not
 * set members. A doc with a set file path is a member whatever the id.
 */
function inAttachmentSet(meta: DocMeta, workspaceId: string): boolean {
  const id = attachmentIdOf(meta);
  if (id === undefined) return false;
  return id !== workspaceId || isAttachmentMember(meta);
}

/** The doc keys this board's docs already hold — the files the repo listing
 *  must not offer a second time, and a second bind for. */
function coveredKeys(src: LibrarySources): Set<string> {
  const covered = new Set<string>();
  for (const meta of src.docs) {
    if (inAttachmentSet(meta, src.workspaceId) || isReservedDocId(meta.docId)) continue;
    const key = src.docKeyOf(meta.docId);
    if (key) covered.add(key);
  }
  return covered;
}

/** Every project file no doc of this board holds yet: the repo's own markdown
 *  first, then whatever the mounts add. One list, built once, so what the page
 *  offers and what `open` accepts can never disagree. */
function looseFiles(src: LibrarySources, repoKey: string, root: string): LooseFile[] {
  const covered = coveredKeys(src);
  const loose: LooseFile[] = [];
  const listed = new Set<string>();
  for (const f of src.markdownFiles(root)) {
    if (covered.has(makeDocKey(repoKey, f.relPath))) continue;
    listed.add(f.relPath);
    loose.push(f);
  }
  for (const f of src.mountedFiles(repoKey)) {
    if (listed.has(f.relPath) || covered.has(makeDocKey(repoKey, f.relPath))) continue;
    listed.add(f.relPath);
    loose.push(f);
  }
  return loose;
}

/**
 * The markdown files this board's Library offers to `POST …/library/open`, by
 * repo-relative path, each answering the MOUNT it was found through or null
 * when the repo listing found it under the project root itself.
 *
 * The distinction is the whole point of this export: a mount remembers the
 * checkout its bytes came from, and that need not be the checkout
 * `projectRoot` answers with. Joining such a path to the project root reads a
 * different working copy's file of the same name, or nothing at all — so the
 * opener resolves a mounted path through the mount rather than through the
 * root, and this map is how it knows which it has.
 */
export function openableFiles(src: LibrarySources): Map<string, string | null> {
  const repoKey = projectRepoKey(src.docs, src.docKeyOf);
  const root = repoKey ? src.projectRoot(repoKey) : null;
  const out = new Map<string, string | null>();
  if (!repoKey || !root) return out;
  for (const f of looseFiles(src, repoKey, root)) {
    if (isMarkdownPath(f.relPath)) out.set(f.relPath, f.fileId ?? null);
  }
  return out;
}

/** A board doc's page on THIS board, or undefined when it has none to open. */
function docHref(workspaceId: string, meta: DocMeta): string | undefined {
  const base = `/workspaces/${encodeURIComponent(workspaceId)}`;
  const id = encodeURIComponent(meta.docId);
  if (meta.type === 'markdown') return `${base}/docs/${id}`;
  if (meta.type === 'mockup' && meta.sourceUrl) return `${base}/mockups/${id}`;
  if (meta.type === 'whiteboard') return `${base}/whiteboards/${id}`;
  if (meta.type === 'app' && meta.sourceUrl) return `${base}/apps/${id}/`;
  return undefined;
}

/** A board doc bound for the Files list, held until every path is known. */
interface DocFileRow {
  docId: string;
  /** The repo its key names, when it has one. */
  repoKey?: string;
  /** Its path in that repo — what it is NAMED by, when the repo is this
   *  board's project and the project is visible from here. */
  relPath?: string;
  /** What it reads as when there is no file name to go by. */
  title: string;
  at?: number;
  created?: number;
  href: string;
  place?: string;
}

/** Build the Library for one board. */
export function buildLibrary(src: LibrarySources): LibraryPayload {
  const meetings: LibraryRow[] = [];
  const docFiles: DocFileRow[] = [];
  const placed: Placed[] = [];
  const repoKey = projectRepoKey(src.docs, src.docKeyOf);
  const root = repoKey ? src.projectRoot(repoKey) : null;

  for (const meta of src.docs) {
    // A review's member (a diff file, a folder bind's opened file) belongs to
    // that review's own page, and a task's description is the task. Neither
    // is a document somebody files on a board.
    if (inAttachmentSet(meta, src.workspaceId) || isReservedDocId(meta.docId)) continue;
    const href = docHref(src.workspaceId, meta);
    if (!href) continue;
    const key = src.docKeyOf(meta.docId);
    const parsed = key ? parseDocKey(key) : undefined;
    const keyRel = parsed?.relPath;
    const title = meta.title?.trim() || (keyRel ? posix.basename(keyRel) : meta.docId);
    const held = src.lastMeeting(meta.docId);
    /**
     * Every huddle is a meeting, whichever button opened it.
     *
     * "Make a plan" and "have a meeting" are two ways into the same thing: a
     * live conversation over a doc with no ticket behind it. A plan used to
     * land under Files, which meant the one surface a person goes to for
     * "where did that conversation go?" answered only half the time — and it
     * was the half they had not pressed. Rule 5 of the docs decision counts
     * both.
     */
    const isHuddle = meta.huddle === true;
    if (held !== undefined || isHuddle) {
      // A meeting keeps its TITLE: its file is a huddle note in the data dir,
      // named after nothing a person chose.
      const startedAt = held?.startedAt ?? meta.createdAt;
      const row: LibraryRow = {
        name: title,
        at: src.fileMtime(meta.docId) ?? meta.lastActivityAt ?? startedAt,
        created: startedAt,
        href,
        docId: meta.docId,
      };
      meetings.push(row);
      placed.push({ row, doc: placedDoc(meta, 'meetings', parsed, src.fileMtime(meta.docId)) });
      continue;
    }
    // The Files list's one clock, for a bound doc exactly as for a loose
    // file: the bytes' own mtime. A whiteboard never has a file — it is its
    // record alone — so its own last activity is its one clock. Any other
    // doc whose file cannot be read keeps no reading rather than a stand-in.
    const fileRow: DocFileRow = {
      repoKey: parsed?.repoKey,
      relPath: keyRel,
      docId: meta.docId,
      title,
      href,
      at:
        meta.type === 'whiteboard'
          ? (meta.lastActivityAt ?? meta.createdAt)
          : src.fileMtime(meta.docId),
      created: createdOnBoard(meta, src.bornHere?.(meta)),
    };
    docFiles.push(fileRow);
    const kind = meta.type === 'mockup' || meta.type === 'whiteboard' ? 'mockups' : 'documents';
    placed.push({ row: fileRow, doc: placedDoc(meta, kind, parsed, fileRow.at) });
  }

  // A hidden project (local-only, off the box) has a key but no root.
  const where = src.placing
    ? placeAll(placed, {
        ...src.placing,
        projectRepoKey: repoKey,
        projectVisible: !repoKey || !!root,
      })
    : undefined;
  const loose = repoKey && root ? looseFiles(src, repoKey, root) : [];
  const project: LibraryProject | null =
    repoKey && root
      ? { name: projectName(repoKey, root), path: abbreviateHome(root, src.home ?? homedir()) }
      : null;

  // A doc is named by its file only when that file is one THIS LISTING
  // ALREADY SHOWS — the project's, and the project visible from here. A doc
  // of some other repo, or any doc at all when a local-only project is hidden
  // off the box, keeps its title: a filename the listing itself is refusing
  // to print must not arrive by the other door.
  const named = (d: DocFileRow): string | undefined =>
    root !== null && d.repoKey === repoKey ? d.relPath : undefined;
  // ONE naming pass over every file the list shows, bound docs included. Run
  // separately, a file and the doc that later held it disambiguated against
  // different sets, so opening `docs/README.md` could move the row from
  // `docs/README.md` to `README.md` — the rename this list must not perform.
  const names = displayNames([
    ...docFiles.flatMap((d) => {
      const rel = named(d);
      return rel === undefined ? [] : [rel];
    }),
    ...loose.map((f) => f.relPath),
  ]);
  // Optional keys are left off rather than written as undefined.
  const extra = (d: { created?: number; place?: string; docId?: string }) => ({
    ...(d.created === undefined ? {} : { created: d.created }),
    ...(d.place === undefined ? {} : { place: d.place }),
    ...(d.docId === undefined ? {} : { docId: d.docId }),
  });
  const files: LibraryRow[] = docFiles.map((d) => {
    const rel = named(d);
    if (rel === undefined) return { name: d.title, at: d.at, href: d.href, ...extra(d) };
    const name = names.get(rel) ?? d.title;
    return { name, at: d.at, href: d.href, folder: folderOf(rel), ...extra(d) };
  });
  for (const f of loose) {
    const [name, folder] = [names.get(f.relPath) ?? f.relPath, folderOf(f.relPath)];
    // No created time: the board made none of these (`createdOnBoard`).
    if (isMarkdownPath(f.relPath)) {
      files.push({ name, at: f.mtimeMs, open: f.relPath, folder });
    } else if (f.fileId) {
      const href = `/mounts/${encodeURIComponent(f.fileId)}/raw`;
      files.push({ name, at: f.mtimeMs, href, folder });
    }
  }

  for (const row of src.sets ?? []) files.push({ ...row });
  meetings.sort(byRecency);
  files.sort(byRecency);
  const out: LibraryPayload = where
    ? { project, meetings, files, where }
    : { project, meetings, files };
  const filed = src.folders;
  if (!filed) return out;
  // A meeting nobody filed is in Meetings; any other unfiled doc is in none.
  for (const [rows, meeting] of [
    [meetings, true],
    [files, false],
  ] as const) {
    for (const row of rows) {
      const folderId = row.docId ? folderOfDoc(filed, row.docId, meeting) : null;
      if (folderId) row.folderId = folderId;
    }
  }
  out.folders = liveFolders(filed);
  return out;
}
