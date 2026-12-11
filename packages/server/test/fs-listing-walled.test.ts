/**
 * A walled lead's repository is kept warm too.
 *
 * Diff reviews of a walled lead's own repository have worked since PR 1509.
 * In such a repository git cannot run synchronously (`gitBarred`), so the
 * listing a request builds itself is a readdir walk of the whole folder on
 * the server's one thread. Its background rescan runs contained git, so it
 * reads nothing on that thread. Keep-warm skipped these roots anyway, because
 * the request's walk had marked them "not listed by git". So a reader who
 * spent 30s on one markdown file paid a full walk on the next one.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, setSystemTime } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardSocketRoots, boardSocketRootsPath } from '../src/board-socket-roots.ts';
import {
  clearListingCache,
  isListedFile,
  isListedFileAsync,
  landsOnListedAsync,
  listedFiles,
  listingAge,
  warmListings,
} from '../src/fs-listing.ts';
import { CONTAINED_WALK, WALK_SLICE, clearCappedFolders } from '../src/fs-scan-contained.ts';
import { clearRepoKinds } from '../src/fs-scan.ts';
import { gitBarred } from '../src/git-hardening.ts';
import { boundFiles } from '../src/slow-fs.ts';
import { waitFor } from './wait-for.ts';

const DARWIN = process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec');
/** Past the listing's five-second freshness window. */
const PAST_TTL_MS = 6_000;

const top = realpathSync(mkdtempSync(join(tmpdir(), 'fs-listing-walled-')));
const roots = new BoardSocketRoots(boardSocketRootsPath(join(top, 'data')), undefined, undefined, {
  home: join(top, 'home'),
  uid: 4242,
  realpath: (p) => realpathSync.native(p),
});
const remove = boundFiles.guards.add(roots);
afterAll(() => {
  remove();
  rmSync(top, { recursive: true, force: true });
});
afterEach(() => {
  setSystemTime();
  clearListingCache();
});

function git(cwd: string, ...args: string[]): void {
  const res = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')}: ${res.stderr}`);
}

/** A walled root holding a committed doc and a folder git ignores. */
function walledRepo(): string {
  const root = join(top, 'harborlight');
  mkdirSync(join(root, 'docs'), { recursive: true });
  mkdirSync(join(root, 'data'));
  writeFileSync(join(root, '.gitignore'), 'data/\n');
  writeFileSync(join(root, 'docs', 'plan.md'), '# Harborlight plan\n');
  writeFileSync(join(root, 'data', 'Riverbend.md'), '# ignored by git\n');
  git(root, 'init', '-q');
  git(root, 'add', '.');
  git(
    root,
    '-c',
    'user.name=Alice',
    '-c',
    'user.email=alice@example.invalid',
    'commit',
    '-qm',
    's',
  );
  expect(roots.set('w-1', [root]).ok).toBe(true);
  return root;
}

describe.skipIf(!DARWIN)('opening a file in a walled lead’s plain folder', () => {
  // No repository, so contained git lists nothing and the folder is walked.
  const root = join(top, 'saltmarsh');
  for (let d = 0; d < 12; d++) {
    mkdirSync(join(root, `bay-${d}`), { recursive: true });
    for (let f = 0; f < 10; f++) writeFileSync(join(root, `bay-${d}`, `tide-${f}.md`), '#\n');
  }
  writeFileSync(join(root, '.env'), 'x\n');
  const saved = { max: CONTAINED_WALK.max, slice: WALK_SLICE.entries };
  beforeAll(() => {
    expect(roots.set('w-2', [root]).ok).toBe(true);
  });
  afterEach(() => {
    CONTAINED_WALK.max = saved.max;
    WALK_SLICE.entries = saved.slice;
    clearCappedFolders();
  });

  it('walks it in slices, so other work runs meanwhile, and keeps the rule', async () => {
    expect(gitBarred(root)).toBe(true);
    WALK_SLICE.entries = 10;
    const ticking = { on: true };
    let between = 0;
    const tick = () => {
      if (!ticking.on) return;
      between++;
      setImmediate(tick);
    };
    setImmediate(tick);
    const [a, b] = await Promise.all([
      isListedFileAsync(root, 'bay-3/tide-7.md'),
      isListedFileAsync(root, '.env'),
    ]);
    ticking.on = false;
    expect([a, b]).toEqual([true, false]);
    // 132 entries in slices of 10.
    expect(between).toBeGreaterThanOrEqual(12);
    expect(await isListedFileAsync(root, '.git/config')).toBe(false);
    expect(
      await landsOnListedAsync(root, 'bay-3/tide-7.md', join(root, 'bay-3/tide-7.md'), []),
    ).toBe('ok');
  });

  it('finds a file made since the listing, and stops admitting one removed past the limit', async () => {
    const late = join(root, 'bay-0', 'late.md');
    expect(await isListedFileAsync(root, 'bay-0/late.md')).toBe(false);
    writeFileSync(late, '#\n');
    const t0 = Date.now();
    setSystemTime(new Date(t0 + 1_000));
    expect(await isListedFileAsync(root, 'bay-0/late.md')).toBe(true);
    rmSync(late);
    setSystemTime(new Date(t0 + 60_000));
    expect(await isListedFileAsync(root, 'bay-0/late.md')).toBe(false);
  });

  it('opens nothing in a folder past the cap', async () => {
    CONTAINED_WALK.max = 50;
    expect(await isListedFileAsync(root, 'bay-3/tide-7.md')).toBe(false);
    // Control: the same file under the real cap.
    CONTAINED_WALK.max = saved.max;
    clearCappedFolders();
    clearListingCache();
    expect(await isListedFileAsync(root, 'bay-3/tide-7.md')).toBe(true);
  });
});

describe.skipIf(!DARWIN)('opening a file in a walled lead’s repository', () => {
  it('opens what the walk lists, not what contained git lists', async () => {
    const root = walledRepo();
    // Git lists this untracked dotfile; no listing the reader sees shows it.
    writeFileSync(join(root, '.git-credentials'), 'x\n');
    expect(await isListedFileAsync(root, '.git-credentials')).toBe(false);
    // Git ignores this one; the file tree shows it.
    expect(await isListedFileAsync(root, 'data/Riverbend.md')).toBe(true);
    rmSync(root, { recursive: true });
  });
});

describe.skipIf(!DARWIN)('the listing of a walled lead’s repository', () => {
  it('is kept warm by contained git once a request has read it', async () => {
    clearRepoKinds();
    const root = walledRepo();
    expect(gitBarred(root)).toBe(true);

    const t0 = Date.now();
    // The first request has no listing to answer from, so it walks the folder.
    // A walk has no ignore file, which is how this control tells it from git.
    expect(isListedFile(root, 'docs/plan.md')).toBe(true);
    expect(listedFiles(root).has('data/Riverbend.md')).toBe(true);

    // The reader is still reading: no request, only the keep-warm tick.
    setSystemTime(new Date(t0 + PAST_TTL_MS));
    expect(warmListings()).toBe(1);
    setSystemTime();
    await waitFor(() => listingAge(root, t0 + PAST_TTL_MS) === 0, {
      describe: 'the background rescan stored its listing',
    });
    // Contained git listed it, so the ignored folder is gone from the listing.
    expect(listedFiles(root).has('data/Riverbend.md')).toBe(false);
    expect(isListedFile(root, 'docs/plan.md')).toBe(true);

    // And the root stays warm: the next tick past the window rescans again.
    setSystemTime(new Date(t0 + 2 * PAST_TTL_MS));
    expect(warmListings()).toBe(1);
  });
});
