import { execFile, spawnSync } from 'node:child_process';
import { join, relative, sep } from 'node:path';
import { isUnsupportedType } from './folder-file-types.ts';
import {
  containedRoot,
  includedStat,
  mapSliced,
  readdirContained,
  readdirContainedAsync,
  readdirPlain,
  readdirPlainAsync,
} from './fs-scan-contained.ts';
import { serverGit } from './git-binary.ts';
import { containedGit, isSafeGitName } from './git-contained.ts';
import { gitBarred, hardenedGitArgs, hardenedGitEnv, noRepositoryAbove } from './git-hardening.ts';
import { heldDrives } from './held-drives.ts';
import { tracked } from './held-sizes.ts';
import { syncWaits } from './sync-waits.ts';

/** Filesystem scanning + file-type gating for folder binds. */

/**
 * Enumerate the files in `root`. Prefer `git ls-files` (cached + untracked,
 * honoring .gitignore) so node_modules/dist/etc are skipped for free; fall
 * back to a recursive readdir with a hardcoded skip set when the folder
 * isn't inside a git repo or git isn't available. Returns absolute paths.
 *
 * Both modes carry a floor, and they are not the same floor. See
 * `isListedFile` — this listing IS the rule for what a share visitor may
 * open, so a name that gets past here is a name a visitor can read.
 *
 * The GIT mode filters `isCredentialShapedName`: `--exclude-standard` honours
 * the ignore files, but `--others` lists UNTRACKED files, so an `.env`,
 * `.npmrc` or `id_rsa` sitting in a checkout that simply never ignored it is
 * listed and served. That is the same credential-leaving-the-box failure the
 * fallback's floor was added for, on the mode the doc called the safe one.
 *
 * The FALLBACK filters the wider `isSecretShapedName` — every dotfile on top
 * of the credential names — because out there no ignore file was ever
 * consulted. That wider rule is deliberately NOT applied to the git mode: a
 * repo's dotfiles are tracked content somebody chose to commit and a reviewer
 * has to be able to read (`.github/workflows`, `.claude/rules`, `.gitignore`
 * itself), and hiding them would break the diff review rather than protect
 * anything.
 *
 * `include` names files to list even though the repository ignores them
 * (`admitIncluded`); the floors above still apply to them.
 */
export function scanFolder(root: string, include: readonly string[] = []): string[] {
  return withIncluded(root, listFolder(root, null), include);
}

function withIncluded(root: string, files: string[], include: readonly string[]): string[] {
  if (include.length === 0) return files;
  const listed = new Set(files);
  for (const abs of admitIncluded(root, include).files) {
    if (!listed.has(abs)) files.push(abs);
  }
  return files;
}

/** A file the scan left out, and the word for why. */
export interface SkippedFile {
  path: string;
  reason: SkipReason;
}

/**
 * Why a scan left a file out. `gitignored` is the repository's own ignore
 * rules; `credential-name` and `hidden` are the floors described above;
 * `skipped-directory` is the fallback's build-output set; `not-a-regular-file`
 * is a symlink, socket or device the fallback does not follow; and
 * `unsupported-type` is a binary nothing in the review can show
 * (`folder-file-types.ts`). A directory left out whole carries a trailing `/`.
 * `not-found` and `bad-path` are an `include` entry naming nothing on disk,
 * or a path outside the folder; `over-include-limit` is one past
 * `MAX_INCLUDE`.
 */
export type SkipReason =
  | 'gitignored'
  | 'credential-name'
  | 'hidden'
  | 'skipped-directory'
  | 'not-a-regular-file'
  | 'unsupported-type'
  | 'not-found'
  | 'bad-path'
  | 'over-include-limit';

/** At most this many `include` entries are looked at; the rest are refused. */
export const MAX_INCLUDE = 1000;

/** At most this many skipped rows are named; `skippedTotal` counts them all. */
export const MAX_SKIPPED = 200;

/**
 * `scanFolder`, plus every file it left out and why, as repo-relative paths.
 *
 * A bind used to answer `skipped: []` whatever the scan dropped, so a folder
 * whose recordings were gitignored reported two files and nothing missing.
 * The ignored half costs a second `git ls-files`, which is why the listing
 * the share rule reads (`isListedFile`) does not ask for it.
 */
export function scanFolderReport(
  root: string,
  include: readonly string[] = [],
): {
  files: string[];
  skipped: SkippedFile[];
  skippedTotal: number;
} {
  const skipped: SkippedFile[] = [];
  return reportOf(root, include, listFolder(root, skipped), skipped);
}

/** `scanFolderReport`, with the event loop free where it would walk the
 *  folder on this thread (`listFolderFree`). */
export async function scanFolderReportFree(
  root: string,
  include: readonly string[] = [],
): Promise<ReturnType<typeof scanFolderReport>> {
  const skipped: SkippedFile[] = [];
  return reportOf(root, include, await listFolderFree(root, skipped), skipped);
}

function reportOf(
  root: string,
  include: readonly string[],
  files: string[],
  scanSkipped: SkippedFile[],
): ReturnType<typeof scanFolderReport> {
  let skipped = scanSkipped;
  if (include.length > 0) {
    const admitted = admitIncluded(root, include);
    const listed = new Set(files);
    const admittedRel = new Set<string>();
    for (const abs of admitted.files) {
      admittedRel.add(relative(root, abs).split(sep).join('/'));
      if (!listed.has(abs)) files.push(abs);
    }
    // A refused include's own reason replaces the row the scan wrote for it:
    // "gitignored" is no longer why an asked-for file is out.
    const refused = new Set(admitted.skipped.map((row) => row.path));
    skipped = skipped.filter((row) => !admittedRel.has(row.path) && !refused.has(row.path));
    skipped.push(...admitted.skipped);
  }
  skipped.sort((a, b) => a.path.localeCompare(b.path));
  return { files, skipped: skipped.slice(0, MAX_SKIPPED), skippedTotal: skipped.length };
}

/**
 * The listing. `-z` is load-bearing: without it git C-quotes every path
 * holding a byte above 0x7f, so a macOS screenshot (U+202F before "PM") was
 * listed as `"Screenshot … 3.04.12\342\200\257PM.png"`, quotes included —
 * counted, shown, and naming no file on disk.
 */
function listFolder(root: string, skipped: SkippedFile[] | null): string[] {
  try {
    return listFolderOrThrow(root, skipped);
  } catch (err) {
    if (!(err instanceof GitListingFailed)) throw err;
    // Fail closed: a repo git could not list shows nothing, rather than a
    // readdir that would show every file its ignore rules hide.
    console.error(`[fs-scan] ${err.message}`);
    return [];
  }
}

/**
 * `listFolder`, naming the same files, for a caller that can wait. Where no
 * git may run (`gitBarred`) the listing is a walk of the whole folder, so
 * that walk gives the event loop a turn between slices. Anywhere else git
 * lists, as `listFolder` does.
 */
async function listFolderFree(root: string, skipped: SkippedFile[] | null): Promise<string[]> {
  heldDrives.refuse(root);
  if (gitBarred(root)) return readdirRecursiveAsync(root, skipped);
  return listFolder(root, skipped);
}

/** `scanFolder`, with the event loop free during a walk (`listFolderFree`). */
export async function scanFolderFree(
  root: string,
  include: readonly string[] = [],
): Promise<string[]> {
  return withIncluded(root, await listFolderFree(root, null), include);
}

/** `scanFolderPaths`, with the event loop free during a walk. */
export async function scanFolderPathsFree(
  root: string,
  include: readonly string[] = [],
): Promise<string[]> {
  const files = await scanFolderFree(root, include);
  return (await mapSliced(files, (abs) => relOf(root, abs))).sort();
}

/**
 * `listFolder`, throwing `GitListingFailed` where it would list nothing, so
 * the listing cache can keep the answer it had (`fs-listing.ts`). On a held
 * drive both throw `DriveHeldError`: an empty listing would read as a folder
 * whose files are gone.
 */
export function listFolderOrThrow(root: string, skipped: SkippedFile[] | null): string[] {
  heldDrives.refuse(root);
  const barred = gitBarred(root);
  const res = gitLsFiles(root, LISTING_ARGS);
  // A walled root's walk below says nothing about its background rescan,
  // which runs contained git: leave that verdict to the rescan.
  if (!barred) noteListing(root, res !== null);
  if (res !== null) {
    const out = admitGitListed(root, res, skipped);
    if (skipped) {
      // `--directory` names an ignored directory once rather than every
      // file under it, so a repo's node_modules is one row, not thousands.
      const ignored = gitLsFiles(root, [
        '--others',
        '--ignored',
        '--exclude-standard',
        '--directory',
      ]);
      for (const rel of ignored ?? []) skipped.push({ path: rel, reason: 'gitignored' });
    }
    return out;
  }
  // The readdir fallback has no ignore file to honour, so it is only for a
  // folder git says is not a repository. A git that failed inside a work tree
  // (a timeout, an exhausted buffer, "dubious ownership") would otherwise
  // list the repo's ignored `service-account.json` and `secrets.yaml`. A
  // root no git may run in (`gitBarred`) is walked, as it always was.
  if (!barred && repoKindSync(root) !== 'not-a-repo') throw new GitListingFailed(root);
  return readdirRecursive(root, skipped);
}

/** `git ls-files` failed in a folder that is, or may be, a git work tree. */
export class GitListingFailed extends Error {
  constructor(root: string) {
    super(`git could not list ${root}; listing nothing rather than every file in it`);
  }
}

type RepoKind = 'work-tree' | 'not-a-repo';

// Roots git said are work trees. Only that answer is kept: a `git init` makes
// a folder a repo, and a kept "not a repo" would send it back to readdir.
const repoKinds = tracked('fs-scan.repoKinds', new Map<string, 'work-tree'>());

/** What `git rev-parse --is-inside-work-tree` said, or null when it could not say. */
type GitAnswer = { error?: Error | null; status: number | null; stdout?: string; stderr?: string };
function repoKindOf(res: GitAnswer): RepoKind | null {
  // No git on this machine at all: nothing can be a repository to it.
  if ((res.error as NodeJS.ErrnoException | null | undefined)?.code === 'ENOENT') {
    return 'not-a-repo';
  }
  // `false` is a `.git` directory or a bare repository: not a work tree, and
  // not a folder to read whole either.
  if (res.status === 0) return res.stdout?.trim() === 'true' ? 'work-tree' : null;
  if (res.status === 128 && /not a git repository/i.test(res.stderr ?? '')) return 'not-a-repo';
  return null;
}

function repoKindSync(root: string): RepoKind | null {
  const kept = repoKinds.get(root);
  if (kept) return kept;
  if (noRepositoryAbove(root)) return 'not-a-repo';
  const res = syncWaits.time('git rev-parse (folder scan)', () =>
    spawnSync(serverGit(), REV_PARSE(root), gitOptions()),
  );
  const kind = repoKindOf(res);
  if (kind === 'work-tree') repoKinds.set(root, kind);
  return kind;
}

async function repoKindAsync(root: string): Promise<RepoKind | null> {
  const kept = repoKinds.get(root);
  if (kept) return kept;
  if (noRepositoryAbove(root)) return 'not-a-repo';
  const kind = await new Promise<RepoKind | null>((resolve) => {
    execFile(serverGit(), REV_PARSE(root), gitOptions(), (err, stdout, stderr) => {
      // An exit code is a number; a spawn failure or a kill is not.
      const code: unknown = err ? (err as { code?: unknown }).code : 0;
      const status = typeof code === 'number' ? code : null;
      resolve(repoKindOf({ error: err, status, stdout, stderr }));
    });
  });
  if (kind === 'work-tree') repoKinds.set(root, kind);
  return kind;
}

/** How long any git here may run before it is killed and counts as failed. */
export const GIT_TIMEOUT = { ms: 30_000 };

/** Every git here: hardened (`git-hardening.ts`), and killed past the limit. */
function gitOptions() {
  return {
    env: hardenedGitEnv(),
    encoding: 'utf8' as const,
    maxBuffer: 64 * 1024 * 1024,
    timeout: GIT_TIMEOUT.ms,
    killSignal: 'SIGKILL' as const,
  };
}

const REV_PARSE = (root: string) =>
  hardenedGitArgs(['-C', root, 'rev-parse', '--is-inside-work-tree']);

/** Forget every root's repository answer. Tests only. */
export function clearRepoKinds(): void {
  repoKinds.clear();
  gitListedRoots.clear();
}

/** Whether git listed each root when last scanned. Only these are kept warm
 *  between requests (`fs-listing.ts`): any other root is a main-thread readdir. */
const gitListedRoots = tracked('fs-scan.gitListedRoots', new Map<string, boolean>());
/**
 * Whether a background rescan of `root` runs git rather than a readdir. A
 * walled lead's root (`gitBarred`) that no rescan has tried yet counts: its
 * rescan runs contained git, and only that rescan can say whether it works.
 */
export const listedByGit = (root: string): boolean => gitListedRoots.get(root) ?? gitBarred(root);
function noteListing(root: string, byGit: boolean): void {
  gitListedRoots.set(root, byGit);
}

const LISTING_ARGS = ['--cached', '--others', '--exclude-standard'];

/** The git mode's floor over what `git ls-files` named, as absolute paths. */
function admitGitListed(root: string, rels: string[], skipped: SkippedFile[] | null): string[] {
  const out: string[] = [];
  for (const rel of rels) {
    const abs = admitOne(root, rel, skipped);
    if (abs !== null) out.push(abs);
  }
  return out;
}

function admitOne(root: string, rel: string, skipped: SkippedFile[] | null): string | null {
  if (!isSafeGitName(rel)) return null;
  const name = rel.split('/').pop() ?? rel;
  const reason = isCredentialShapedName(name)
    ? 'credential-name'
    : isUnsupportedType(name)
      ? 'unsupported-type'
      : null;
  if (reason) skipped?.push({ path: rel, reason });
  return reason ? null : join(root, rel);
}

/**
 * `scanFolderPaths` with the `git` subprocess off the event loop, for a
 * listing a request must not hold the server for (`fs-listing.ts`'s
 * background rescan, the Library's listing). The readdir fallback gives the
 * loop a turn between slices of the walk; the include `lstat`s stay
 * synchronous, at most `MAX_INCLUDE` of them.
 */
export async function scanFolderPathsAsync(
  root: string,
  include: readonly string[] = [],
): Promise<string[]> {
  heldDrives.refuse(root);
  const barred = gitBarred(root);
  const contained = barred ? containedGit(root, ['ls-files', '-z', ...LISTING_ARGS]) : null;
  const rels = contained
    ? await contained.then((r) => (r.ok ? r.stdout.split('\0').filter((rel) => rel !== '') : null))
    : barred || noRepositoryAbove(root)
      ? null
      : await new Promise<string[] | null>((resolve) => {
          // A hung git is killed (`gitOptions`), so the cache's in-flight mark clears.
          execFile(
            serverGit(),
            hardenedGitArgs(['-C', root, 'ls-files', '-z', ...LISTING_ARGS]),
            gitOptions(),
            (err, stdout) => resolve(err ? null : stdout.split('\0').filter((rel) => rel !== '')),
          );
        });
  let files: string[];
  noteListing(root, rels !== null);
  // Sliced like the walk: 200k paths took ~280ms to admit and spell back.
  if (rels !== null) files = await mapSliced(rels, (rel) => admitOne(root, rel, null));
  else if (barred || (await repoKindAsync(root)) === 'not-a-repo') {
    files = await readdirRecursiveAsync(root, null);
  }
  // Rejects, so the cache keeps the listing it had (see `listFolderOrThrow`).
  else throw new GitListingFailed(root);
  const listed = withIncluded(root, files, include);
  return (await mapSliced(listed, (abs) => relOf(root, abs))).sort();
}

/**
 * The files of `include` that may be listed although the repository ignores
 * them, and every entry that may not, with why.
 *
 * An include is the owner's agent saying "this one, by name": a folder of
 * screen recordings is gitignored by every repo that keeps them, and without
 * this the only way to show one was to edit the ignore file. It widens
 * nothing else. Each entry names one file, not a directory or a pattern; the
 * credential names and every dotted path stay refused, as does a binary the
 * review cannot show, and a symlink is never followed, so an include cannot
 * reach outside the folder or behind one of the floors above.
 *
 * Called from the bind and from `isListedFile`'s cached rescan, never per
 * request: `lstatSync` is synchronous, like the `git` subprocess beside it.
 */
export function admitIncluded(
  root: string,
  include: readonly string[],
): { files: string[]; skipped: SkippedFile[] } {
  const files: string[] = [];
  const skipped: SkippedFile[] = [];
  for (const [i, raw] of include.entries()) {
    if (i >= MAX_INCLUDE) {
      skipped.push({ path: String(raw), reason: 'over-include-limit' });
      continue;
    }
    const rel = normalizeIncludePath(raw);
    if (rel === null) {
      skipped.push({ path: String(raw), reason: 'bad-path' });
      continue;
    }
    const name = rel.split('/').pop() ?? rel;
    const reason = isCredentialShapedName(name)
      ? 'credential-name'
      : rel.split('/').some((seg) => seg.startsWith('.'))
        ? 'hidden'
        : isUnsupportedType(name)
          ? 'unsupported-type'
          : null;
    if (reason) {
      skipped.push({ path: rel, reason });
      continue;
    }
    const abs = join(root, rel);
    const stat = includedStat(abs);
    if (typeof stat === 'string') {
      skipped.push({ path: rel, reason: stat });
      continue;
    }
    if (!stat.isFile()) skipped.push({ path: rel, reason: 'not-a-regular-file' });
    else files.push(abs);
  }
  return { files, skipped };
}

/** An include entry as a folder-relative POSIX path, or null outside it. */
function normalizeIncludePath(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const segs = raw
    .replace(/\\/g, '/')
    .split('/')
    .filter((seg) => seg !== '' && seg !== '.');
  if (raw.startsWith('/') || segs.length === 0 || segs.includes('..')) return null;
  // A control character names no file anybody typed, and a newline in a
  // listed path is how a log line or a header gets forged. C1 controls and
  // the two Unicode line separators break lines too.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching them is the point
  if (/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(raw)) return null;
  return segs.join('/');
}

/** `git ls-files -z <args>` under `root`, or null when git cannot answer. */
function gitLsFiles(root: string, args: string[]): string[] | null {
  if (gitBarred(root) || noRepositoryAbove(root)) return null;
  let res: ReturnType<typeof spawnSync>;
  try {
    res = syncWaits.time('git ls-files (folder scan)', () =>
      spawnSync(
        serverGit(),
        hardenedGitArgs(['-C', root, 'ls-files', '-z', ...args]),
        gitOptions(),
      ),
    );
  } catch {
    return null;
  }
  if (res.status !== 0 || typeof res.stdout !== 'string') return null;
  return res.stdout.split('\0').filter((rel) => rel !== '');
}

/** Repo-relative POSIX paths for every scanned file, sorted. */
export function scanFolderPaths(root: string, include: readonly string[] = []): string[] {
  return toSortedRel(root, scanFolder(root, include));
}

/** `scanFolderPaths`, throwing `GitListingFailed` instead of listing nothing. */
export function scanFolderPathsOrThrow(root: string, include: readonly string[] = []): string[] {
  return toSortedRel(root, withIncluded(root, listFolderOrThrow(root, null), include));
}

function toSortedRel(root: string, files: string[]): string[] {
  return files.map((abs) => relOf(root, abs)).sort();
}

function relOf(root: string, abs: string): string {
  return relative(root, abs).split(sep).join('/');
}

const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.next', 'coverage']);

/**
 * Names that hold a credential often enough that neither listing mode may
 * show them — the floor BOTH modes share.
 *
 * The git mode's guarantee is `--exclude-standard`, and it covers exactly the
 * files somebody remembered to ignore. `--others` lists untracked files, so a
 * `.env` written into a checkout that never had a rule for it is listed like
 * any other new file, and `isListedFile` then lets a share visitor open it.
 * The names below are the ones whose contents are a credential by convention
 * rather than by accident, so refusing them costs a reviewer nothing they
 * came for.
 *
 * Kept to NAMES, never contents: a scanner that reads files to guess would
 * open every file in the repo on every rescan, and a miss would still be a
 * credential leaving the box.
 */
export function isCredentialShapedName(name: string): boolean {
  const lower = name.toLowerCase();
  // Environment and tool credential files, including their `.env.local` /
  // `.env.production` suffixed forms.
  if (lower === '.env' || lower.startsWith('.env.')) return true;
  if (lower === '.npmrc' || lower === '.netrc' || lower === '.pgpass') return true;
  if (lower === '.htpasswd' || lower === '.pypirc') return true;
  // Key and certificate material, which carries no dot prefix.
  if (lower.endsWith('.pem') || lower.endsWith('.key') || lower.endsWith('.p12')) return true;
  if (lower.endsWith('.pfx') || lower.endsWith('.keystore')) return true;
  // `id_rsa`, `id_ed25519`, and every other ssh private key's default name.
  if (lower.startsWith('id_')) return true;
  return false;
}

/**
 * Filenames the fallback refuses even though nothing ignored them.
 *
 * `isListedFile` is the rule that decides what a share visitor may open, and
 * inside a repo the guarantee behind it is `git ls-files --exclude-standard`
 * plus the credential floor above. Outside a git repo there is no ignore file
 * to honour and no `git` answer to trust, so the fallback widens that floor
 * to every dotfile. It used to have none at all: the dot-prefix test applied
 * to DIRECTORIES only, so a `bind_folder` on a non-repo directory listed
 * `.env`, `.npmrc` and `.netrc` in the tree and `openContextFile` served them.
 *
 * Deliberately conservative rather than clever. A dotfile in a directory
 * nobody has put under version control is far more likely to be configuration
 * than something a reviewer wants to read, and a false refusal here shows up
 * as one missing row in a tree — a visible, harmless failure — while a false
 * admission is a credential leaving the box.
 */
export function isSecretShapedName(name: string): boolean {
  // Every dotfile. `.env`, `.env.local`, `.npmrc`, `.netrc`, `.pgpass`,
  // `.aws/…` (its directory is skipped anyway) — one rule instead of a list
  // that stops being complete.
  if (name.startsWith('.')) return true;
  return isCredentialShapedName(name);
}

/** Why the walk does not enter a folder, or null to enter it: any dotdir,
 *  and the hardcoded heavy dirs. */
function dirSkip(name: string): SkipReason | null {
  return name.startsWith('.') ? 'hidden' : SKIP_DIRS.has(name) ? 'skipped-directory' : null;
}

/** Why the walk does not list a file, or null to list it. */
function fileSkip(name: string): SkipReason | null {
  if (isCredentialShapedName(name)) return 'credential-name';
  if (isSecretShapedName(name)) return 'hidden';
  return isUnsupportedType(name) ? 'unsupported-type' : null;
}

const SKIPS = {
  skipDir: dirSkip,
  skipFile: fileSkip,
  notRegular: 'not-a-regular-file',
} as const;

function readdirRecursive(root: string, skipped: SkippedFile[] | null): string[] {
  const contained = containedRoot(root);
  if (contained) return readdirContained(root, contained, skipped, SKIPS);
  return readdirPlain(root, root, skipped, SKIPS);
}

/** `readdirRecursive`, giving the event loop a turn between slices. */
function readdirRecursiveAsync(root: string, skipped: SkippedFile[] | null): Promise<string[]> {
  const contained = containedRoot(root);
  if (contained) return readdirContainedAsync(root, contained, skipped, SKIPS);
  return readdirPlainAsync(root, root, skipped, SKIPS);
}
