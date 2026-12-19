/**
 * Which git the server starts.
 *
 * On a Mac `git` on PATH is usually `/usr/bin/git`, Apple's launcher, which
 * asks Xcode where the real git is. Its answer is cached per user, and the
 * server turns that cache off (`bin.ts`, `xcrun_nocache`) because a lead can
 * write it. Without the cache the launcher starts `xcodebuild` several times,
 * 1.3 to 3 seconds, and a synchronous call holds the main thread for all of it.
 *
 * So the server asks `xcrun` once, at start and off the main thread, and runs
 * the real git from then on. Until that answers, when it fails, and off macOS,
 * the answer is plain `git`.
 */
import { execFile } from 'node:child_process';
import { constants, accessSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { pickGit } from './git-contained.ts';

const LAUNCHER = '/usr/bin/git';
const XCRUN_TIMEOUT_MS = 60_000;

let found: string | null = null;

/** The git to start: the real one once known and still there, else `git`. */
export function serverGit(): string {
  // Xcode can be moved or replaced while the server runs.
  return found !== null && existsSync(found) ? found : 'git';
}

/** What `xcrun --find git` prints. Rejects when it fails or outlives `timeoutMs`. */
export function findWithXcrun(
  xcrun = '/usr/bin/xcrun',
  timeoutMs = XCRUN_TIMEOUT_MS,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      xcrun,
      ['--find', 'git'],
      {
        encoding: 'utf8',
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        // A lead can write the cache, and this answer is kept.
        env: { ...process.env, xcrun_nocache: '1' },
      },
      (err, stdout) => (err ? reject(err) : resolve(stdout.trim())),
    );
  });
}

/** Whether `path` is a real git that only root can change (`pickGit`'s rule). */
export function isTrustedGit(path: string): boolean {
  if (path === LAUNCHER || !path.startsWith('/') || !path.endsWith(LAUNCHER)) return false;
  if (pickGit([{ git: path, prefix: dirname(dirname(path)) }]) === null) return false;
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export interface GitLookup {
  platform: string;
  /** Where PATH finds `git`. */
  onPath: () => string | null;
  /** Asks for the real git's path. */
  find: () => Promise<string>;
  trusted: (path: string) => boolean;
}

const REAL_LOOKUP: GitLookup = {
  platform: process.platform,
  onPath: () => Bun.which('git', { PATH: process.env.PATH ?? '' }),
  find: findWithXcrun,
  trusted: isTrustedGit,
};

/** Look the real git up, for `serverGit` to answer from then on. Never rejects. */
export async function resolveServerGit(lookup: Partial<GitLookup> = {}): Promise<void> {
  const { platform, onPath, find, trusted } = { ...REAL_LOOKUP, ...lookup };
  found = null;
  if (platform !== 'darwin' || onPath() !== LAUNCHER) return;
  try {
    const path = await find();
    if (trusted(path)) {
      found = path;
      console.log(`[git] starting ${path}`);
    } else console.error('[git] xcrun named no git the server can use; staying on /usr/bin/git');
  } catch {
    console.error('[git] xcrun did not say where git is; staying on /usr/bin/git');
  }
}
