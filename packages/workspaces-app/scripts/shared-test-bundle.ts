/**
 * One build of the app bundle per CI job, shared by every browser test that
 * asks for one.
 *
 * Each browser test's driver runs `build.ts --outdir <its own folder>`: 66
 * drivers, each building the same source twice over (`buildOnce`'s two
 * passes), and several of them in every browser shard. With
 * `CW_TEST_APP_BUNDLE` naming a folder, the first build to finish moves its
 * output there, and every `--outdir` build after it in the job is a symlink
 * to that folder instead of a build.
 *
 * Only CI's browser jobs set the variable, where the source cannot change
 * during the job. A developer's machine never shares: its source changes
 * between runs, and a kept bundle would go stale with nothing to say so.
 *
 * Two drivers that start at once both build, and the second one to finish
 * keeps its own output where it built it. The shared folder is published by
 * one rename, after `READY` is written into it, so a reader never sees half
 * of it.
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export const SHARED_BUNDLE_ENV = 'CW_TEST_APP_BUNDLE';
/** Written last into a finished bundle, before it is published. */
export const READY = 'READY';

/** The shared folder for this build, or null when this build must not share:
 *  no variable, no `--outdir` (the repo's own `dist/`), or `--watch`. */
export function sharedBundleDir(
  env: Record<string, string | undefined>,
  outdirGiven: boolean,
  isWatch: boolean,
): string | null {
  const dir = env[SHARED_BUNDLE_ENV]?.trim();
  // Absolute, because a symlink's relative target is read from the link's
  // own folder, not from where the build ran.
  return dir && outdirGiven && !isWatch ? resolve(dir) : null;
}

function linkTo(shared: string, dist: string): void {
  rmSync(dist, { recursive: true, force: true });
  mkdirSync(dirname(dist), { recursive: true });
  symlinkSync(shared, dist, 'dir');
}

/** Points `dist` at the shared bundle if one is finished. True when it did,
 *  and the build has nothing left to do. */
export function reuseSharedBundle(shared: string, dist: string): boolean {
  if (!existsSync(join(shared, READY))) return false;
  linkTo(shared, dist);
  return true;
}

/**
 * Offers a finished build in `dist` as the shared bundle. Moves it there and
 * links `dist` to it when nobody has published yet; otherwise leaves `dist`
 * as it is, a complete build of the same source.
 */
export function publishSharedBundle(shared: string, dist: string, writeReady: () => void): void {
  if (existsSync(join(shared, READY))) return;
  writeReady();
  mkdirSync(dirname(shared), { recursive: true });
  const part = `${shared}.part-${process.pid}`;
  let moved = true;
  try {
    renameSync(dist, part);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
    // `dist` sits on another filesystem: copy it, and leave it in place.
    cpSync(dist, part, { recursive: true });
    moved = false;
  }
  try {
    renameSync(part, shared);
  } catch (err) {
    // ENOTEMPTY or EEXIST: somebody published first. Anything else is a
    // fault worth seeing, since it turns sharing off for the rest of the
    // job. Either way ours is a whole build: keep it where it was asked for.
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOTEMPTY' && code !== 'EEXIST') {
      console.error(`[workspaces-app] could not publish the shared bundle at ${shared}: ${code}`);
    }
    if (moved) renameSync(part, dist);
    else rmSync(part, { recursive: true, force: true });
    return;
  }
  linkTo(shared, dist);
}

/**
 * `build.ts`'s whole run: the shared bundle when one is finished, otherwise
 * `build`, whose output is then offered as the shared bundle.
 */
export async function buildShared(
  dist: string,
  outdirGiven: boolean,
  isWatch: boolean,
  build: () => Promise<void>,
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const shared = sharedBundleDir(env, outdirGiven, isWatch);
  if (shared && reuseSharedBundle(shared, dist)) {
    console.log(`[workspaces-app] ${dist} is the job's shared bundle, ${shared}`);
    return;
  }
  await build();
  if (shared && existsSync(join(dist, 'app.js'))) {
    publishSharedBundle(shared, dist, () => writeFileSync(join(dist, READY), ''));
  }
}
