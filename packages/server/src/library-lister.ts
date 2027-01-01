import type { Stats } from 'node:fs';
import { join } from 'node:path';
import { mapSliced } from './fs-scan-contained.ts';
import { GitListingFailed, scanFolderPaths, scanFolderPathsAsync } from './fs-scan.ts';
import { DriveHeldError, heldDrives } from './held-drives.ts';
import { heldSizes, sumOf, tracked } from './held-sizes.ts';
import { boundFiles } from './slow-fs.ts';

/**
 * The project's markdown files, as the Library lists them: the repo walk and
 * the stat behind each row's modified clock. Split out of `library.ts`, which
 * re-exports all three names, so the build there stays a pure function over
 * injected sources.
 */

/** One file in the project, as a lister found it. */
export interface ProjectFile {
  /** POSIX, relative to the repo root. */
  relPath: string;
  mtimeMs: number;
}

/**
 * When the board made this doc, or undefined when it made nothing.
 *
 * Recently Created lists content born on the board: a doc with no file (a
 * whiteboard, say), or one whose file did not exist until the board wrote
 * it (`seededFromFile: false`). A doc that only gave a file already on disk
 * a record has no created time, and neither does a bound doc from before
 * the flag existed, which cannot say which it was. Where git can read the
 * file no file clock stands in: a `git pull` or a fresh clone writes a new
 * file, so a birth time moves with every change that arrives that way, which
 * is how Recently Created came to read as Recently Modified. Where it cannot,
 * the first bind reads a file born seconds before its record as written for
 * it, and `bornHere` applies the same rule to docs bound before that.
 */
export function createdOnBoard(
  meta: { createdAt: number; sourceUrl?: string; seededFromFile?: boolean },
  /** The file was born for this record where git could not tell: see
   *  `bornForRecord`. Only a doc that says it bound an existing file reads it. */
  bornHere = false,
): number | undefined {
  if (meta.sourceUrl === undefined || meta.seededFromFile === false) return meta.createdAt;
  if (meta.seededFromFile === true && bornHere) return meta.createdAt;
  return undefined;
}

/** How long before its record a file may be born and still count as written
 *  for it: an agent writes the file, then binds it, seconds apart. */
export const BORN_FOR_RECORD_MS = 120_000;

/** Clock rounding between a file's birth and the record made just after it. */
const BIRTH_SKEW_MS = 2_000;

/**
 * Whether a file born at `birthtimeMs` was written for a doc record made at
 * `createdAt`: born at most two minutes before it, never after it.
 *
 * The evidence for a file git cannot read: one outside any repository, or in
 * a walled lead's tree where git did not run when the doc was first bound.
 * Read at the bind, because write-back renames a new file over the old one.
 * A pull or a clone writes a file with a fresh birth too, so where git can
 * read the file its answer decides instead (`noteFirstFill` in
 * file-binding.ts). A file a later pull or save replaced was born after the
 * record: it does not count. A filesystem with no birth time may report 0,
 * which does not count, or its change time, which a later `chmod` moves past
 * the bytes' own mtime. A real birth is never after the mtime, so that does
 * not count either.
 */
export function bornForRecord(createdAt: number, birthtimeMs: number, mtimeMs: number): boolean {
  if (!(birthtimeMs > 0) || birthtimeMs > mtimeMs + BIRTH_SKEW_MS) return false;
  return birthtimeMs <= createdAt + BIRTH_SKEW_MS && createdAt - birthtimeMs <= BORN_FOR_RECORD_MS;
}

/** How long one repo walk is reused. A Library load is a page view, and a
 *  person flipping between the page and a doc should not re-walk the repo. */
const SCAN_TTL_MS = 10_000;

/**
 * The lister the Library page reads with. Called directly it answers on the
 * spot, walking the repo synchronously when its cache is cold or stale, as
 * the run-output reader wants. `ready` is the Library load's way in: the
 * walk runs with the event loop free (`scanFolderPathsAsync`), and a stale
 * listing is answered at once while a fresh one is built behind it. A
 * Library load on a 200k-entry tree used to hold the whole server 5.7s.
 */
export interface MarkdownLister {
  (root: string): readonly ProjectFile[];
  ready?: (root: string) => Promise<readonly ProjectFile[]>;
}

/**
 * The project's markdown files, from `git ls-files --cached --others
 * --exclude-standard` — the listing the all-files tree already trusts, with
 * its credential-name floor — plus each file's mtime.
 *
 * `statSync` rather than a read: a stat never materializes a cloud-synced
 * file, so an online-only file costs a syscall, not a download.
 */
export function createMarkdownLister(now: () => number = Date.now): MarkdownLister {
  // `at` is when the listing landed, so its freshness window starts then: a
  // rebuild slower than the window, stamped with its start, would arrive
  // already stale and every load after it would start another. `started` is
  // when it was asked for, so an older build never replaces a newer one.
  const cache = new Map<string, { at: number; started: number; files: ProjectFile[] }>();
  heldSizes.register('library-lister.files', cache, (m) =>
    sumOf(m.values(), (c) => c.files.length),
  );
  const building = tracked('library-lister.building', new Map<string, Promise<ProjectFile[]>>());
  const store = (root: string, started: number, files: ProjectFile[]): ProjectFile[] => {
    const held = cache.get(root);
    if (!held || held.started <= started) cache.set(root, { at: now(), started, files });
    return files;
  };
  const build = (root: string): Promise<ProjectFile[]> => {
    const running = building.get(root);
    if (running) return running;
    const started = now();
    const next = scanFolderPathsAsync(root)
      .catch((err: unknown) => {
        // Fail closed, as the synchronous scan does: a repo git could not
        // list shows nothing rather than a walk past its ignore rules.
        if (!(err instanceof GitListingFailed)) throw err;
        // Git was stopped because its drive did not answer.
        heldDrives.refuse(root);
        console.error(`[library] ${err.message}`);
        return [];
      })
      .then((rels) => statSliced(root, rels))
      .then((files) => store(root, started, files))
      .finally(() => building.delete(root));
    building.set(root, next);
    return next;
  };
  const list = (root: string): readonly ProjectFile[] => {
    const hit = cache.get(root);
    if (hit && now() - hit.at < SCAN_TTL_MS) return hit.files;
    // The last list, or a refusal: an empty one would say there are no files.
    if (heldDrives.held(root)) {
      if (hit) return hit.files;
      throw new DriveHeldError();
    }
    const started = now();
    return store(root, started, statAll(root, scanFolderPaths(root)));
  };
  const ready = async (root: string): Promise<readonly ProjectFile[]> => {
    const hit = cache.get(root);
    if (!hit) {
      return build(root);
    }
    if (now() - hit.at >= SCAN_TTL_MS) {
      build(root).catch((err: unknown) =>
        console.error('[library] background listing failed', err),
      );
    }
    return hit.files;
  };
  return Object.assign(list, { ready });
}

/** The markdown file `relPath` names, with its two clocks, or null. */
function statOne(root: string, relPath: string): ProjectFile | null {
  if (!relPath.toLowerCase().endsWith('.md')) return null;
  // Missing, now a file (ENOTDIR) or unreadable (EACCES): one bad path
  // drops its own row, and the page owes the reader every other file.
  let st: Stats;
  try {
    // Guarded: a plain stat follows a link out of a walled lead's project.
    st = boundFiles.guards.statSync(join(root, relPath));
  } catch (err) {
    if (err instanceof DriveHeldError) throw err;
    return null;
  }
  return st.isFile() ? { relPath, mtimeMs: st.mtimeMs } : null;
}

function statAll(root: string, rels: readonly string[]): ProjectFile[] {
  const files: ProjectFile[] = [];
  for (const rel of rels) {
    const f = statOne(root, rel);
    if (f) files.push(f);
  }
  return files;
}

/** `statAll`, giving the event loop a turn between slices of the walk's size. */
function statSliced(root: string, rels: readonly string[]): Promise<ProjectFile[]> {
  return mapSliced(rels, (rel) => statOne(root, rel));
}
