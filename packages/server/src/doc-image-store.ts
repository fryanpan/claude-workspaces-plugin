import { randomBytes } from 'node:crypto';
import {
  constants,
  closeSync,
  mkdirSync,
  openSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { realpathSync } from './real-path.ts';

/**
 * Where a pasted, dropped or picked image is kept: `images/` beside the
 * bound `.md`, under a name nothing else holds.
 *
 * A folder rather than the `.md`'s own directory, because a doc folder is
 * usually a repo directory full of other docs: one subfolder keeps the
 * pasted files together where a person can find and prune them, and
 * `![](images/x.png)` is the spelling GitHub renders and most markdown
 * guides use. The read route (`routes/doc-assets.ts`) serves it unchanged.
 */
export const IMAGE_FOLDER = 'images';

/**
 * 10 MB. A full-screen retina screenshot is 2–8 MB as PNG and a phone photo
 * 3–5 MB as JPEG, so a person's paste fits; the file usually lands in a git
 * repo, where anything much larger is a cost every clone pays.
 */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export type ImageExt = '.png' | '.jpg' | '.gif' | '.webp';

/**
 * The type the BYTES say, never the header or the name. Raster types only:
 * an SVG is a document that can carry script, and nothing a paste produces
 * needs it.
 */
export function sniffImage(b: Uint8Array): ImageExt | null {
  const at = (i: number, ...want: number[]) => want.every((v, k) => b[i + k] === v);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return '.png';
  if (at(0, 0xff, 0xd8, 0xff)) return '.jpg';
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return '.gif';
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return '.webp';
  return null;
}

/** A readable stem of the name a browser gave the file: no path, no extension. */
export function imageStem(name: string | null | undefined): string {
  const base = (name ?? '').split(/[/\\]/).pop() ?? '';
  const stem = base
    .replace(/\.[^.]*$/, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  return stem === '' ? 'image' : stem;
}

export type StoreResult =
  | { ok: true; src: string }
  | { ok: false; reason: 'not-a-folder' | 'outside' | 'no-free-name' };

const ATTEMPTS = 8;

/**
 * Write `bytes` to `images/<stem>-<suffix><ext>` beside `mdPath`.
 *
 * `wx` is what makes it never overwrite: the create fails if ANY entry holds
 * the name, a dangling symlink included, and the next suffix is tried. The
 * folder must be a real directory at its own path — a symlinked `images/`
 * is refused, so nothing is written outside the doc's tree.
 *
 * Under a walled lead's root (`lands`, from `boundFiles.guards.landsFor`),
 * the doc's folder is judged before anything is made in it, the file is
 * created `O_EXCL|O_NOFOLLOW` and judged again by where the descriptor
 * really is before a byte goes in, so a folder swapped for a link on the
 * way creates nothing outside; refused, only that new file is removed.
 */
/** Made new, never through a link at its name. */
const CREATE_FLAGS = constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

export function storeImageBeside(
  mdPath: string,
  bytes: Uint8Array,
  ext: ImageExt,
  stem: string,
  suffix: () => string = () => randomBytes(4).toString('hex'),
  lands: ((real: string) => boolean) | null = null,
): StoreResult {
  const docDir = realpathSync(dirname(mdPath));
  if (lands && !lands(docDir)) return { ok: false, reason: 'outside' };
  const folder = join(docDir, IMAGE_FOLDER);
  try {
    mkdirSync(folder, { recursive: true });
  } catch {
    return { ok: false, reason: 'not-a-folder' };
  }
  if (realpathSync(folder) !== folder) return { ok: false, reason: 'outside' };
  for (let i = 0; i < ATTEMPTS; i++) {
    const name = `${stem}-${suffix()}${ext}`;
    let fd: number;
    const path = join(folder, name);
    try {
      // Read-write: /dev/fd/<n> refuses an lstat on a write-only descriptor.
      fd = openSync(path, CREATE_FLAGS, 0o644);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw err;
    }
    let refused = false;
    try {
      refused = lands !== null && !lands(realpathSync(`/dev/fd/${fd}`));
      if (!refused) writeSync(fd, bytes);
    } finally {
      closeSync(fd);
    }
    if (refused) {
      try {
        unlinkSync(path);
      } catch {}
      return { ok: false, reason: 'outside' };
    }
    return { ok: true, src: `${IMAGE_FOLDER}/${name}` };
  }
  return { ok: false, reason: 'no-free-name' };
}

/** The two calls `storeImageInTree` makes, as `PathGuards` answers them. */
export interface ImageTree {
  mkdirSync(dir: string): void;
  createNewSync(path: string, bytes: Uint8Array): void;
}

/**
 * `storeImageBeside` for a doc under a walled lead's root. No `realpath` is
 * taken of the lead's folders: `tree` makes `images/` and the file one name
 * at a time, each judged in the folder above it, so a link anywhere on the
 * way stores nothing and creates nothing outside.
 */
export function storeImageInTree(
  mdPath: string,
  bytes: Uint8Array,
  ext: ImageExt,
  stem: string,
  tree: ImageTree,
  suffix: () => string = () => randomBytes(4).toString('hex'),
): StoreResult {
  const folder = join(dirname(mdPath), IMAGE_FOLDER);
  try {
    tree.mkdirSync(folder);
  } catch (err) {
    return { ok: false, reason: (err as NodeJS.ErrnoException).code ? 'not-a-folder' : 'outside' };
  }
  for (let i = 0; i < ATTEMPTS; i++) {
    const name = `${stem}-${suffix()}${ext}`;
    try {
      tree.createNewSync(join(folder, name), bytes);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') continue;
      if (code === 'ENOTDIR' || code === 'ENOENT') return { ok: false, reason: 'not-a-folder' };
      return { ok: false, reason: 'outside' };
    }
    return { ok: true, src: `${IMAGE_FOLDER}/${name}` };
  }
  return { ok: false, reason: 'no-free-name' };
}

/** What the assets route serves beside a doc, by extension. */
export const IMAGE_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};

/** Each segment decoded alone, or null when any of them could climb out. */
export function decodeSegments(raw: string): string[] | null {
  const parts = raw.split('/');
  const out: string[] = [];
  for (const part of parts) {
    let seg: string;
    try {
      seg = decodeURIComponent(part);
    } catch {
      return null;
    }
    if (seg === '' || seg === '.' || seg === '..') return null;
    if (seg.includes('/') || seg.includes('\\') || seg.includes('\0')) return null;
    out.push(seg);
  }
  return out.length > 0 ? out : null;
}

/** The real path of `segments` under `root`, or null when it is outside or not a file. */
export function resolveInside(root: string, segments: string[]): string | null {
  let realRoot: string;
  let real: string;
  try {
    realRoot = realpathSync(root);
    real = realpathSync(join(realRoot, ...segments));
  } catch {
    return null;
  }
  if (!real.startsWith(realRoot + sep)) return null;
  try {
    return statSync(real).isFile() ? real : null;
  } catch {
    return null;
  }
}

/** The most folders an image path may climb above its `.md`. */
export const MAX_IMAGE_CLIMB = 32;

/** `?up=` as a climb: a whole number from 0 to `MAX_IMAGE_CLIMB`, or null. */
export function climbOf(raw: string | null): number | null {
  if (raw === null) return 0;
  if (!/^\d{1,2}$/.test(raw)) return null;
  const n = Number(raw);
  return n <= MAX_IMAGE_CLIMB ? n : null;
}

const holds = (folder: string, path: string): boolean => {
  const rel = relative(folder, path);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

/** Where a `.md` sits, as `climbRootOf` judges how far its images may climb. */
export interface ClimbPlace {
  /** The attached folder the doc is a member of (`attach_folder`, a folder browse). */
  workspaceRoot?: string;
  /** A mounted project folder holding the `.md`. */
  mountedFolder: string | null;
  /** The git checkout holding the `.md` (`findWorktreeRoot`), for a doc bound alone. */
  checkoutRoot: string | null;
  /** The owner's home directory. */
  home: string;
}

/**
 * How far a `.md`'s `../` images may climb.
 *
 * A doc in a folder the board exposes climbs to the outermost such folder
 * holding it: the attached folder it is a member of, or a mounted project
 * folder. Everything under either is already readable on the board.
 *
 * A doc bound alone (`attach_markdown`) climbs to the root of the git checkout
 * holding it: the project the owner bound it from, and how a docs site lays
 * out `sub/doc.mdx` beside `images/`. This widens reach: an editor can name
 * any image file in that checkout and read it. Never when that root is the
 * home directory or a folder above it, where "the project" would be every
 * file the owner has.
 *
 * With none of these, the `.md`'s own folder: no climb.
 */
export function climbRootOf(md: string, place: ClimbPlace): string {
  const exposed = [place.workspaceRoot, place.mountedFolder].filter(
    (f): f is string => typeof f === 'string' && isAbsolute(f) && holds(f, md),
  );
  exposed.sort((a, b) => a.length - b.length);
  if (exposed[0]) return exposed[0];
  const checkout = place.checkoutRoot;
  if (checkout && isAbsolute(checkout) && holds(checkout, md)) {
    const home = resolve(place.home);
    const atOrAboveHome = resolve(checkout) === home || holds(resolve(checkout), home);
    if (!atOrAboveHome) return checkout;
  }
  return dirname(md);
}

/** The minimum of a mount table `mountedFolderHolding` reads. */
export interface MountLookup {
  locate(abs: string): { repoKey: string; checkoutRoot: string; relPath: string } | null;
  registry: { liveMounts(repoKey: string): Array<{ relPath: string }> };
}

/** The outermost mounted folder holding `abs`, in the checkout `abs` is in, or null. */
export function mountedFolderHolding(mounts: MountLookup, abs: string): string | null {
  const loc = mounts.locate(abs);
  if (!loc) return null;
  const covering = mounts.registry
    .liveMounts(loc.repoKey)
    .map((m) => m.relPath)
    .filter((r) => r === '' || loc.relPath.startsWith(`${r}/`))
    .sort((a, b) => a.length - b.length);
  const rel = covering[0];
  return rel === undefined ? null : join(loc.checkoutRoot, ...rel.split('/').filter(Boolean));
}

/**
 * Where an image path a bound doc names points, and the folder its real path
 * has to stay inside.
 *
 * With no climb that folder is the `.md`'s own, as it always was. A path that
 * climbs, `../images/x.png`, is how a docs site lays out a doc in `sub/` and
 * its images in a sibling folder, and GitHub renders it. It may climb as far
 * as `climbRoot` (`climbRootOf`) and no further. Lexical only: the caller
 * still resolves the real path and requires it under `root`, or reads it
 * through `tree-fs.ts` under a walled lead's root, so a link on the way is
 * judged for where it lands.
 */
export function imageTarget(
  md: string,
  up: number,
  segments: string[],
  climbRoot: string,
): { asked: string; root: string } | null {
  const dir = dirname(md);
  if (up === 0) return { asked: join(dir, ...segments), root: dir };
  let from = dir;
  for (let i = 0; i < up; i++) from = dirname(from);
  if (from !== climbRoot && !holds(climbRoot, from)) return null;
  return { asked: join(from, ...segments), root: climbRoot };
}

/**
 * Whether a climb from `md` to `asked` crosses into or out of a guarded tree
 * (a walled lead's root). Refused the same way on every platform: with the
 * contained calls the two must sit under the same root, and without them
 * (`treeFsMode() === 'legacy'`, so `containedOf` answers null) a guarded
 * `asked` must have a guarded `md`. A guard that throws counts as crossing.
 */
export function climbCrossesGuard(
  guards: { covers(path: string): boolean; containedOf(path: string): { root: string } | null },
  md: string,
  asked: string,
): boolean {
  try {
    if (guards.covers(asked) !== guards.covers(md)) return true;
    return (guards.containedOf(asked)?.root ?? null) !== (guards.containedOf(md)?.root ?? null);
  } catch {
    return true;
  }
}

/** `asked` as the names below `root`, for `resolveInside`. */
export function namesUnder(root: string, asked: string): string[] {
  return relative(root, asked).split(sep);
}
