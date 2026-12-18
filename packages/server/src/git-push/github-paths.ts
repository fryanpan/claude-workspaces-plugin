/**
 * Which paths under `.github/` a push touches.
 *
 * The commits are the lead's, and on the Mac the project machine's, so the
 * cost of reading them is bounded here. A few hundred bytes of nested trees
 * can name billions of paths, and git's recursive `--name-only` holds them
 * all in memory. So the question "does it touch `.github/`" goes to
 * `rev-list`, which stops at the first difference, and the names come from
 * reading one level of changed directories at a time, up to `MAX_READS`.
 */
import type { ScratchRepo } from './git.ts';

/** git's own name for a directory with nothing in it. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const PATHSPEC = ':(top,icase).github';
/** `git diff-tree` runs spent on names; past it, the ones found so far are the answer. */
const MAX_READS = 40;

/**
 * Paths under `.github/` that `tip` adds, changes or deletes against what
 * upstream holds, at most `max`. Two reads, so neither alone is the gap:
 * `base` against `tip` (what the branch looks like next to upstream), and
 * every commit that `upstream` does not reach, merges against each parent,
 * so a workflow added in one commit and removed in the next still counts.
 * Matched case-insensitively. Null when git cannot say, which the caller
 * treats as touching.
 */
export async function githubPaths(
  repo: ScratchRepo,
  base: string | null,
  tip: string,
  upstream: readonly string[],
  max: number,
): Promise<string[] | null> {
  const touching = await repo.git([
    'rev-list',
    '--full-history',
    `--max-count=${max}`,
    tip,
    '--not',
    ...upstream,
    '--',
    PATHSPEC,
  ]);
  if (touching.code !== 0) return null;
  const pairs: [string, string][] = base ? [[base, tip]] : [];
  const commits = touching.stdout.split('\n').filter(Boolean);
  for (const sha of commits) {
    const parents = await repo.git(['rev-parse', `${sha}^@`]);
    if (parents.code !== 0) return null;
    const of = parents.stdout.split('\n').filter(Boolean);
    for (const p of of.length > 0 ? of : [EMPTY_TREE]) pairs.push([p, sha]);
  }
  const found = new Set<string>();
  let reads = 0;
  // Each entry is two directories to compare, and the path they stand at.
  const queue: [string, string, string][] = pairs.map(([a, b]) => [a, b, '']);
  for (const [a, b, at] of queue) {
    if (found.size >= max || reads >= MAX_READS) break;
    reads += 1;
    const changed = await changedIn(repo, a, b);
    if (!changed) return null;
    for (const c of changed) {
      if (at === '' && c.name.toLowerCase() !== '.github') continue;
      // Neither grows past what is read or returned: one directory may hold a million names.
      if (!c.dirs) {
        if (found.size < max) found.add(`${at}${c.name}`);
      } else if (queue.length < pairs.length + MAX_READS) {
        queue.push([...c.dirs, `${at}${c.name}/`]);
      }
    }
  }
  // A commit that touches it is never reported as touching nothing.
  if (found.size === 0 && (commits.length > 0 || queue.some(([, , at]) => at !== ''))) {
    return ['.github/'];
  }
  return [...found].sort().slice(0, max);
}

interface Changed {
  name: string;
  /** The directory before and after, when either side is one. */
  dirs?: [string, string];
}

/** What differs between two trees, one level deep. */
async function changedIn(repo: ScratchRepo, a: string, b: string): Promise<Changed[] | null> {
  const r = await repo.git(['diff-tree', '--raw', '-z', '--no-renames', a, b]);
  if (r.code !== 0) return null;
  const out: Changed[] = [];
  const parts = r.stdout.split('\0');
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const m = /^:(\d{6}) (\d{6}) ([0-9a-f]{40}) ([0-9a-f]{40}) /.exec(parts[i] ?? '');
    const name = parts[i + 1];
    if (!m || !name) return null;
    const [, was, now, from = '', to = ''] = m;
    const tree = '040000';
    // A name that turned from a file into a directory comes as two rows.
    const dirs: [string, string] = [
      was === tree ? from : EMPTY_TREE,
      now === tree ? to : EMPTY_TREE,
    ];
    out.push(was === tree || now === tree ? { name, dirs } : { name });
  }
  return out;
}
