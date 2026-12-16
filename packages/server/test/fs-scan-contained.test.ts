/**
 * `fs-scan-contained.ts` lists a folder under a walled lead's root through
 * `tree-fs.ts`: files spelled from the folder asked for, links and FIFOs
 * skipped with the caller's reason, skipped folders reported but `.git`
 * never named, and a refused root listing nothing. A folder outside every
 * root takes the plain walk (the control). macOS only. Fixtures synthetic.
 */
import { afterAll, afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardSocketRoots, boardSocketRootsPath } from '../src/board-socket-roots.ts';
import {
  CAPPED_RETRY,
  CONTAINED_WALK,
  WALK_SLICE,
  clearCappedFolders,
  containedRoot,
  includedStat,
  readdirContained,
  readdirContainedAsync,
  readdirPlain,
  readdirPlainAsync,
} from '../src/fs-scan-contained.ts';
import {
  scanFolderFree,
  scanFolderPaths,
  scanFolderPathsFree,
  scanFolderReport,
  scanFolderReportFree,
} from '../src/fs-scan.ts';
import { boundFiles } from '../src/slow-fs.ts';
import { setTreeNativeForTest, treeNative } from '../src/tree-fs-native.ts';
import { makeFifo } from './fifo.ts';
import { waitFor } from './wait-for.ts';

const top = realpathSync(mkdtempSync(join(tmpdir(), 'scan-contained-')));
const root = join(top, 'harborlight');
const outside = join(top, 'riverbend');
mkdirSync(join(root, 'docs', 'deep'), { recursive: true });
mkdirSync(join(root, '.git'));
mkdirSync(join(root, 'build'));
mkdirSync(outside);
writeFileSync(join(root, 'docs', 'plan.md'), '# plan\n');
writeFileSync(join(root, 'docs', 'deep', 'notes.md'), '# notes\n');
writeFileSync(join(root, 'docs', 'skip.bin'), 'x');
writeFileSync(join(outside, 'secret.md'), 'riverbend');
symlinkSync(outside, join(root, 'docs', 'out'));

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

type Why = 'skipped-dir' | 'binary' | 'not-a-regular-file';
const skips = {
  skipDir: (name: string): Why | null =>
    name === '.git' || name === 'build' ? 'skipped-dir' : null,
  skipFile: (name: string): Why | null => (name.endsWith('.bin') ? 'binary' : null),
  notRegular: 'not-a-regular-file' as const,
};

describe.skipIf(process.platform !== 'darwin')('the folder scan under a walled lead’s root', () => {
  expect(roots.set('w-harbor', [root]).ok).toBe(true);
  makeFifo(join(root, 'docs', 'pipe.md'));

  it('lists the files, skips a link, a FIFO and named folders, and never names .git', () => {
    const c = containedRoot(root);
    expect(c).not.toBeNull();
    const skipped: Array<{ path: string; reason: Why }> = [];
    const listed = readdirContained(root, c ?? 'refused', skipped, skips).sort();
    expect(listed).toEqual([join(root, 'docs', 'deep', 'notes.md'), join(root, 'docs', 'plan.md')]);
    expect(skipped).toContainEqual({ path: 'docs/out', reason: 'not-a-regular-file' });
    expect(skipped).toContainEqual({ path: 'docs/pipe.md', reason: 'not-a-regular-file' });
    expect(skipped).toContainEqual({ path: 'docs/skip.bin', reason: 'binary' });
    expect(skipped).toContainEqual({ path: 'build/', reason: 'skipped-dir' });
    expect(skipped.some((s) => s.path.startsWith('.git'))).toBe(false);
  });

  it('spells a subfolder’s entries from that subfolder', () => {
    const sub = join(root, 'docs');
    const c = containedRoot(sub);
    const listed = readdirContained(sub, c ?? 'refused', null, skips).sort();
    expect(listed).toEqual([join(sub, 'deep', 'notes.md'), join(sub, 'plan.md')]);
  });

  it('lists nothing for a refused root, and nothing through a linked subfolder', () => {
    expect(readdirContained(root, 'refused', null, skips)).toEqual([]);
    const linked = join(root, 'docs', 'out');
    const c = containedRoot(linked);
    expect(c).not.toBeNull();
    expect(readdirContained(linked, c ?? 'refused', null, skips)).toEqual([]);
  });

  it('stats an include from a descriptor, refusing one behind a link', () => {
    expect(includedStat(join(root, 'docs', 'plan.md'))).toHaveProperty('size', 7);
    expect(includedStat(join(root, 'docs', 'out', 'secret.md'))).toBe('not-a-regular-file');
    expect(includedStat(join(root, 'docs', 'gone.md'))).toBe('not-found');
  });

  it('takes the plain walk for a folder outside every root (control)', () => {
    expect(containedRoot(outside)).toBeNull();
    expect(includedStat(join(outside, 'secret.md'))).toHaveProperty('size', 9);
  });

  /**
   * The walk a Library load ran in prod: 200k entries under a walled root,
   * read in one go, then nothing listed. The cap and the slice are lowered
   * so a small tree is past both; the loop's turns are counted by a tick
   * re-armed with `setImmediate`, which a synchronous walk never lets run.
   */
  describe('the sliced walk', () => {
    const big = join(top, 'saltmarsh');
    for (let d = 0; d < 12; d++) {
      mkdirSync(join(big, `bay-${d}`), { recursive: true });
      for (let f = 0; f < 10; f++) writeFileSync(join(big, `bay-${d}`, `tide-${f}.md`), '#\n');
    }
    expect(roots.set('w-salt', [big]).ok).toBe(true);
    const saved = {
      max: CONTAINED_WALK.max,
      slice: WALK_SLICE.entries,
      retry: CAPPED_RETRY.ms,
    };
    afterEach(() => {
      setTreeNativeForTest(undefined);
      clearCappedFolders();
      CAPPED_RETRY.ms = saved.retry;
      CONTAINED_WALK.max = saved.max;
      WALK_SLICE.entries = saved.slice;
    });

    async function turnsDuring<T>(work: () => Promise<T>): Promise<{ turns: number; value: T }> {
      let turns = 0;
      let done = false;
      const tick = () => {
        if (done) return;
        turns++;
        setImmediate(tick);
      };
      setImmediate(tick);
      const value = await work();
      done = true;
      return { turns, value };
    }

    it('lists what the synchronous walk lists, a turn of the loop per slice', async () => {
      WALK_SLICE.entries = 10;
      const c = containedRoot(big) ?? 'refused';
      const want = readdirContained(big, c, null, skips).sort();
      expect(want.length).toBe(120);
      const { turns, value } = await turnsDuring(() => readdirContainedAsync(big, c, null, skips));
      expect(value.sort()).toEqual(want);
      // 132 entries (12 folders, 120 files) in slices of 10.
      expect(turns).toBeGreaterThanOrEqual(12);
    });

    it('stops at the cap and lists nothing, still a slice at a time', async () => {
      WALK_SLICE.entries = 10;
      CONTAINED_WALK.max = 50;
      const c = containedRoot(big) ?? 'refused';
      expect(readdirContained(big, c, null, skips)).toEqual([]);
      clearCappedFolders();
      const { turns, value } = await turnsDuring(() => readdirContainedAsync(big, c, null, skips));
      expect(value).toEqual([]);
      expect(turns).toBeGreaterThan(0);
      // Control: the same tree under the real cap lists every file.
      CONTAINED_WALK.max = saved.max;
      clearCappedFolders();
      expect((await readdirContainedAsync(big, c, null, skips)).length).toBe(120);
    });

    /** How many folders a walk has read since, through the real call. */
    function countReads(): () => number {
      const real = treeNative();
      if (!real) throw new Error('no native calls');
      let reads = 0;
      setTreeNativeForTest({
        ...real,
        readdirFd: (fd, max) => {
          reads++;
          return real.readdirFd(fd, max);
        },
      });
      return () => reads;
    }

    it('does not walk a folder past the cap again, and lists nothing meanwhile', async () => {
      CONTAINED_WALK.max = 50;
      const c = containedRoot(big) ?? 'refused';
      const reads = countReads();
      expect(readdirContained(big, c, null, skips)).toEqual([]);
      const first = reads();
      expect(first).toBeGreaterThan(0);
      expect(readdirContained(big, c, null, skips)).toEqual([]);
      expect(await readdirContainedAsync(big, c, null, skips)).toEqual([]);
      expect(reads()).toBe(first);
      // Control: another folder is still read.
      expect(
        readdirContained(join(big, 'bay-1'), { root: big, abs: join(big, 'bay-1') }, null, skips)
          .length,
      ).toBe(10);
      expect(reads()).toBe(first + 1);
    });

    it('lists the folder again once it is under the cap, with no walk in the sync caller', async () => {
      CONTAINED_WALK.max = 50;
      const c = containedRoot(big) ?? 'refused';
      expect(readdirContained(big, c, null, skips)).toEqual([]);
      CONTAINED_WALK.max = saved.max;
      CAPPED_RETRY.ms = 0;
      WALK_SLICE.entries = 10;
      const reads = countReads();
      // The call that finds the retry due lists nothing: the walk it starts
      // is cut into slices, so only its first is read before it returns.
      expect(readdirContained(big, c, null, skips)).toEqual([]);
      expect(reads()).toBeLessThan(13);
      CAPPED_RETRY.ms = saved.retry;
      await waitFor(() => readdirContained(big, c, null, skips).length === 120, {
        describe: 'the sliced walk found the folder under the cap',
      });
    });

    it('lists for a tree, a refresh and a bind with the loop free, the same files', async () => {
      WALK_SLICE.entries = 10;
      const want = scanFolderPaths(big);
      expect(want.length).toBe(120);
      for (const work of [
        () => scanFolderPathsFree(big),
        async () => (await scanFolderFree(big)).map((abs) => abs.slice(big.length + 1)).sort(),
      ]) {
        const { turns, value } = await turnsDuring(work);
        expect(value).toEqual(want);
        expect(turns).toBeGreaterThanOrEqual(12);
      }
      const bind = await turnsDuring(() => scanFolderReportFree(big));
      expect(bind.value).toEqual(scanFolderReport(big));
      expect(bind.turns).toBeGreaterThanOrEqual(12);
    });

    it('slices the plain walk the same way, outside every root (control)', async () => {
      WALK_SLICE.entries = 10;
      mkdirSync(join(outside, 'deep', 'er'), { recursive: true });
      writeFileSync(join(outside, 'deep', 'er', 'x.md'), '#\n');
      const want = readdirPlain(outside, outside, null, skips).sort();
      expect(want).toEqual([join(outside, 'deep', 'er', 'x.md'), join(outside, 'secret.md')]);
      const { value } = await turnsDuring(() => readdirPlainAsync(outside, outside, null, skips));
      expect(value.sort()).toEqual(want);
    });
  });
});
