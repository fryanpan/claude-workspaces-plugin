import { join } from 'node:path';
import {
  GitListingFailed,
  listedByGit,
  scanFolderPathsAsync,
  scanFolderPathsFree,
  scanFolderPathsOrThrow,
} from './fs-scan.ts';
import { gitBarred } from './git-hardening.ts';
import { DriveHeldError, heldDrives } from './held-drives.ts';
import { heldSizes, sumOf, tracked } from './held-sizes.ts';
import { realPathUnder } from './safe-path.ts';

/**
 * Which files of a folder bind may be opened: the listing `fs-scan.ts`
 * produces, cached per root, and the checks that read it.
 *
 * Split out of `fs-scan.ts` when the cache stopped running `git` on the
 * request path (below, at `cachedListing`).
 */

/**
 * Is `relPath` one of the files the tree SHOWS for `root`?
 *
 * The all-files tree is `scanFolderPaths(root)` — `git ls-files --cached
 * --others --exclude-standard` in a repo — so an ignored file never appears
 * in it, and on top of that the credential names never do either
 * (`isCredentialShapedName`), because `--others` lists untracked files and an
 * un-ignored `.env` is one. OUTSIDE a repo the listing falls back to a
 * recursive readdir, which has no ignore file to honour; there the floor
 * widens to every dotfile as well (`isSecretShapedName`).
 * `openContextFile` / `openEditableFile` used to accept any path that
 * merely existed under the root, which let a caller who knew the name open
 * `.env` or a credentials dump the tree had deliberately hidden; and a
 * review root is a whole repository, reachable by a share visitor.
 * (Urgent-fixes ticket, 2026-09-02.) The rule is now the tree's rule: a path
 * opens only if the listing contains it.
 *
 * Anything under `.git/` is refused before the listing is consulted. Git
 * never lists its own directory, but a rescan is a subprocess and `.git`
 * holds the one thing (config, hooks, packed refs) that should never need
 * one to be refused.
 *
 * Cached per root so this is not a subprocess per request: a hit is served
 * from the cached listing, rescanned in the background once it is
 * `LISTING_TTL_MS` old and rescanned before answering once it is
 * `LISTING_MAX_AGE_MS` old (`cachedListing`), and a MISS on a listing older
 * than `MISS_RESCAN_MS` rescans once before answering — a file created a
 * moment ago (an agent writing while the reviewer clicks) is found rather
 * than refused for the rest of the window. A miss on a fresh listing stays a
 * miss, which bounds a hammering caller to one subprocess per
 * `MISS_RESCAN_MS` per root.
 */
export function isListedFile(
  root: string,
  relPath: string,
  include: readonly string[] = [],
): boolean {
  if (relPath.split('/').includes('.git')) return false;
  const now = Date.now();
  const key = listingKey(root, include);
  let entry = cachedListing(key, root, include, now);
  if (entry.paths.has(relPath)) return true;
  if (now - entry.at >= MISS_RESCAN_MS) entry = refreshListing(key, root, include, now, entry);
  return entry.paths.has(relPath);
}

/**
 * `isListedFile` for a caller that can wait, which every request that opens a
 * file can. Where no git may run in `root` (`gitBarred`), a cold, expired or
 * missed listing was a walk of the whole folder inside the request, up to
 * `CONTAINED_WALK.max` entries; here it is the same walk in slices, so other
 * requests are answered meanwhile. Never contained git's listing: that names
 * dotfiles the walk refuses and omits ignored files the tree shows. Every rule is
 * `isListedFile`'s: a path opens only if a listing holds it, and an expired
 * listing admits nothing.
 */
export async function isListedFileAsync(
  root: string,
  relPath: string,
  include: readonly string[] = [],
): Promise<boolean> {
  if (!gitBarred(root)) return isListedFile(root, relPath, include);
  if (relPath.split('/').includes('.git')) return false;
  const asked = Date.now();
  const key = listingKey(root, include);
  inUse.set(key, { root, include, at: asked });
  startKeepWarm();
  let entry = listingCache.get(key);
  if (!entry || asked - entry.at > LISTING_MAX_AGE_MS) entry = await rescan(key, root, include);
  else if (asked - entry.at > LISTING_TTL_MS) refreshInBackground(key, root, include);
  // A miss on a listing from before the question rescans. Twice at most: the
  // first may join a scan that was already running when the file was made.
  for (let tries = 0; tries < 2 && !entry.paths.has(relPath); tries++) {
    if (entry.at >= asked || Date.now() - entry.at < MISS_RESCAN_MS) break;
    entry = await rescan(key, root, include);
  }
  return entry.paths.has(relPath);
}

/** Rescans requests are waiting on, so a burst of them shares one. */
const rescanning = tracked('fs-listing.rescanning', new Map<string, Promise<Listing>>());

function rescan(key: string, root: string, include: readonly string[]): Promise<Listing> {
  const running = rescanning.get(key);
  if (running) return running;
  const at = Date.now();
  const generation = cacheGeneration;
  const next = scanFolderPathsFree(root, include)
    .then((paths) => {
      const current = listingCache.get(key);
      if (current && current.at > at) return current;
      const entry = { at, paths: new Set(paths) };
      return generation === cacheGeneration ? storeListing(key, entry) : entry;
    })
    .finally(() => {
      if (rescanning.get(key) === next) rescanning.delete(key);
    });
  rescanning.set(key, next);
  return next;
}

/**
 * The paths `isListedFile` admits for `root`, from the same cache, which may
 * be a few seconds old. For a caller that has to search the listing
 * rather than ask about one path, such as turning a member's docId back into
 * the file it names.
 */
export function listedFiles(root: string, include: readonly string[] = []): ReadonlySet<string> {
  return cachedListing(listingKey(root, include), root, include, Date.now()).paths;
}

/**
 * Whether the file `clean` really serves is one the set shows. Git lists a
 * symlink under its own name, so the listing, the exclude and the credential
 * floor had judged only the link: `clip.mp4 -> .env`, with `.env` ignored,
 * passed every check and streamed `.env` (security review, 2026-10-18). The
 * file it lands on must be inside the root AND pass the same rules itself.
 * A link to a listed file stays allowed — it reaches nothing the tree does
 * not already show. `not-listed` rather than a reason naming the target, so
 * a hidden target's existence is not told.
 *
 * One rule for every path that reads a set's file: the request paths in
 * `doc-store-workspaces.ts`, and the two that read at bind time — a browse
 * bind's entry and a working-tree diff's members (`bind-diff.ts`), which
 * read through the link before any request asked (security review,
 * 2026-10-19). `excludes` are normalized, as `normalizeExcludes` gives them.
 */
export function landsOnListed(
  root: string,
  clean: string,
  abs: string,
  excludes: readonly string[],
  include: readonly string[] = [],
): 'ok' | 'bad-path' | 'not-listed' {
  const landed = landing(root, clean, abs, excludes);
  if (landed.verdict !== undefined) return landed.verdict;
  return isListedFile(root, landed.target, include) ? 'ok' : 'not-listed';
}

/** `landsOnListed` for a caller that can wait (`isListedFileAsync`). */
export async function landsOnListedAsync(
  root: string,
  clean: string,
  abs: string,
  excludes: readonly string[],
  include: readonly string[] = [],
): Promise<'ok' | 'bad-path' | 'not-listed'> {
  const landed = landing(root, clean, abs, excludes);
  if (landed.verdict !== undefined) return landed.verdict;
  return (await isListedFileAsync(root, landed.target, include)) ? 'ok' : 'not-listed';
}

/** Where `clean` lands, or the verdict when the listing is not needed. */
function landing(
  root: string,
  clean: string,
  abs: string,
  excludes: readonly string[],
):
  | { verdict: 'ok' | 'bad-path' | 'not-listed'; target?: undefined }
  | { verdict?: undefined; target: string } {
  const target = realPathUnder(root, abs);
  if (target === null) return { verdict: 'bad-path' };
  if (target === clean) return { verdict: 'ok' };
  if (excludes.some((p) => target === p || target.startsWith(`${p}/`))) {
    return { verdict: 'not-listed' };
  }
  return { target };
}

/**
 * A browse bind's entry doc: the root README, else the first markdown, else
 * the first file of `sorted`, skipping each one `landsOnListed` refuses. The
 * entry binds before any request could ask, so it needs the check itself.
 * `entry` is undefined when every file was refused.
 */
export function browseEntry(
  root: string,
  sorted: readonly string[],
  excludes: readonly string[],
  include: readonly string[] = [],
): { entry: string | undefined; refused: string[] } {
  const candidates = new Set([
    ...sorted.filter((r) => r.toLowerCase() === 'readme.md'),
    ...sorted.filter((r) => r.toLowerCase().endsWith('.md')),
    ...sorted,
  ]);
  const refused: string[] = [];
  for (const rel of candidates) {
    if (landsOnListed(root, rel, join(root, rel), excludes, include) === 'ok') {
      return { entry: rel, refused };
    }
    refused.push(rel);
  }
  return { entry: undefined, refused };
}

/** A set's include is part of its listing, so it is part of the cache key:
 *  two sets on one root with different includes list different files. */
function listingKey(root: string, include: readonly string[]): string {
  return include.length === 0 ? root : `${root}\0${include.join('\0')}`;
}

function cachedListing(
  key: string,
  root: string,
  include: readonly string[],
  now: number,
): Listing {
  inUse.set(key, { root, include, at: now });
  startKeepWarm();
  const entry = listingCache.get(key);
  if (!entry) return refreshListing(key, root, include, now, null);
  // Past the hard limit a hit waits for the rescan, as every stale hit used
  // to: a rescan that keeps failing or hanging must not leave a file that
  // was removed or newly ignored admitted for good.
  if (now - entry.at > LISTING_MAX_AGE_MS) return refreshListing(key, root, include, now, null);
  // A stale listing still answers, and the rescan runs beside the request
  // rather than in front of it. Every diff or folder page opened more than
  // five seconds after the last one used to run `git ls-files` synchronously
  // inside its first request (51 ms on this repo's 3,656 files, idle), holding
  // every other request on the server for the length of it. A HIT on a stale
  // listing is a file that was listed seconds ago; the open after it reads
  // the file off the main thread and finds it gone if it is. A MISS still
  // rescans before refusing (`isListedFile`).
  if (now - entry.at > LISTING_TTL_MS) refreshInBackground(key, root, include);
  return entry;
}

/** Keys with a background rescan in flight, so a burst of stale hits starts one. */
const refreshing = tracked('fs-listing.refreshing', new Set<string>());

function refreshInBackground(key: string, root: string, include: readonly string[]): void {
  if (refreshing.has(key) || rescanning.has(key)) return;
  refreshing.add(key);
  const startedAt = Date.now();
  const generation = cacheGeneration;
  scanFolderPathsAsync(root, include)
    .then((paths) => {
      // Dated from when git was asked, and dropped when a newer listing (a
      // miss's own rescan) or a clear landed while it ran.
      const current = listingCache.get(key);
      if (generation !== cacheGeneration || (current && current.at >= startedAt)) return;
      storeListing(key, { at: startedAt, paths: new Set(paths) });
    })
    // A failed rescan keeps the listing it had; the next stale hit tries again.
    .catch(() => {})
    .finally(() => refreshing.delete(key));
}

/**
 * Roots a request read recently, kept fresh between requests.
 *
 * A hit on a listing older than `LISTING_MAX_AGE_MS` rescans before it
 * answers, on the server's one thread. A reader who spends more than thirty
 * seconds on one file of a diff paid that on the next: the page's companion
 * open waited for `git ls-files`, and so did every other request on the
 * server (36-152 ms on this repo, 2,051 ms once on a loaded Mac).
 * So a root read in the last `LISTING_KEEP_WARM_MS` is rescanned in the
 * background whenever it is past `LISTING_TTL_MS`, and stays well inside the
 * limit while its reader reads. The limit itself is unchanged: a file removed
 * or newly ignored stops being admitted within it, as before. Only a root git
 * listed is kept warm; a plain folder is rescanned on request, as before.
 */
const inUse = tracked(
  'fs-listing.inUse',
  new Map<string, { root: string; include: readonly string[]; at: number }>(),
);
export const LISTING_KEEP_WARM_MS = 15 * 60_000;
/** How often keep-warm looks. An object so a test can shorten it. */
export const KEEP_WARM_TICK = { ms: 10_000 };
let keepWarm: ReturnType<typeof setInterval> | null = null;

function startKeepWarm(): void {
  if (keepWarm) return;
  keepWarm = setInterval(warmListings, KEEP_WARM_TICK.ms);
  keepWarm.unref?.();
}

/**
 * One keep-warm pass: start a background rescan of each root read in the
 * last `LISTING_KEEP_WARM_MS` whose listing is past `LISTING_TTL_MS`, and
 * forget the rest. Returns how many rescans it started.
 */
export function warmListings(): number {
  const now = Date.now();
  let started = 0;
  for (const [key, use] of inUse) {
    if (now - use.at > LISTING_KEEP_WARM_MS) {
      inUse.delete(key);
      continue;
    }
    // Only a root git lists, plain or contained: any other is walked by a
    // readdir on this thread, which a cloud-sync folder can hold for as long
    // as it likes.
    if (!listedByGit(use.root)) continue;
    const entry = listingCache.get(key);
    if (!entry || now - entry.at <= LISTING_TTL_MS || refreshing.has(key)) continue;
    refreshInBackground(key, use.root, use.include);
    started++;
  }
  if (inUse.size === 0 && keepWarm) {
    clearInterval(keepWarm);
    keepWarm = null;
  }
  return started;
}

/** How old `root`'s listing is at `now`, or null when there is none. Tests only. */
export function listingAge(
  root: string,
  now: number,
  include: readonly string[] = [],
): number | null {
  const entry = listingCache.get(listingKey(root, include));
  return entry ? now - entry.at : null;
}

/** Is the keep-warm interval running? Tests only. */
export function keepWarmRunning(): boolean {
  return keepWarm !== null;
}

/** Forget every cached listing, and stop keep-warm. Tests only. */
export function clearListingCache(): void {
  listingCache.clear();
  rescanning.clear();
  inUse.clear();
  if (keepWarm) clearInterval(keepWarm);
  keepWarm = null;
  cacheGeneration++;
}

/** Bumped by a clear, so a rescan started before it cannot repopulate the cache. */
let cacheGeneration = 0;

const LISTING_TTL_MS = 5_000;
/** The oldest listing a hit is answered from without a rescan first. */
const LISTING_MAX_AGE_MS = 30_000;
const MISS_RESCAN_MS = 250;
const LISTING_CACHE_MAX_ROOTS = 64;
interface Listing {
  at: number;
  paths: Set<string>;
}
const listingCache = new Map<string, Listing>();
heldSizes.register('fs-listing.paths', listingCache, (m) => sumOf(m.values(), (l) => l.paths.size));

/**
 * Rescan now. When git fails on a repository, `keep` is answered instead (a
 * miss's rescan keeps the listing it already refused from), or, with
 * nothing to keep, an empty listing. The empty listing is stored, so a repo
 * git keeps refusing reruns git at most once per `MISS_RESCAN_MS` (a miss
 * on it) rather than on every request, and admits nothing meanwhile.
 */
function refreshListing(
  key: string,
  root: string,
  include: readonly string[],
  now: number,
  keep: Listing | null,
): Listing {
  let paths: string[];
  try {
    paths = scanFolderPathsOrThrow(root, include);
  } catch (err) {
    if (err instanceof DriveHeldError && keep) return keep;
    if (!(err instanceof GitListingFailed)) throw err;
    console.error(`[fs-listing] ${err.message}`);
    // Git stopped because its drive did not answer: not an empty folder.
    if (!keep) heldDrives.refuse(root);
    return keep ?? storeListing(key, { at: now, paths: new Set() });
  }
  return storeListing(key, { at: now, paths: new Set(paths) });
}

function storeListing(key: string, entry: Listing): Listing {
  // Re-insert so the Map keeps insertion order as recency; evict the oldest
  // root once too many reviews have been opened on distinct repos.
  listingCache.delete(key);
  listingCache.set(key, entry);
  if (listingCache.size > LISTING_CACHE_MAX_ROOTS) {
    const oldest = listingCache.keys().next().value;
    if (oldest !== undefined) listingCache.delete(oldest);
  }
  return entry;
}
