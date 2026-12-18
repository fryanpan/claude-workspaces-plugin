/**
 * The parallel server-suite runner's own arithmetic.
 *
 * The three things that could go silently wrong here are all "ran less than
 * you think": a file the enumerator never found, a shard split that drops
 * one (scripts/server-durations.test.ts), and a coverage merge that keeps only the last chunk. The last of those
 * was a real bug in this file's first draft — every worker pointed at one
 * coverage directory, bun rewrote it per chunk, and the merged number came
 * out at 35.7% against a floor of 95 because it had measured a fraction of
 * the suite. So each of the three has a test that fails when it returns.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseLcov } from './coverage.ts';
import { memoryTree, moduleGraph } from './module-graph.ts';
import { REAL_GIT } from './real-git-budget.ts';
import {
  REPO_ROOT,
  SUITE_DIR,
  compactLcov,
  discover,
  filterArgs,
  interleave,
  mergeLcov,
  pipeFiles,
  planChunks,
} from './test-server.ts';

const temps: string[] = [];
const tmp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'test-server-'));
  temps.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('discover', () => {
  it('finds a test file nothing has committed yet', () => {
    // The hole this exists to not repeat: `coverage` and `test:audit` both
    // enumerate with `git ls-files`, so a test file that is written but not
    // staged is invisible to them. `bun test <dir>` walks the filesystem, and
    // so must anything that replaces it — otherwise a builder's new test
    // silently does not run in the gate they ran to check it.
    const root = tmp();
    mkdirSync(join(root, 'suite'));
    writeFileSync(join(root, 'suite', 'brand-new.test.ts'), 'export {};');
    expect(discover(root, 'suite')).toEqual(['suite/brand-new.test.ts']);
  });

  it('takes the file shapes bun test takes, and leaves the helpers alone', () => {
    const root = tmp();
    mkdirSync(join(root, 'suite', 'nested'), { recursive: true });
    for (const name of [
      'a.test.ts',
      'b.test.tsx',
      'c_test.ts',
      'd.spec.ts',
      'e_spec.js',
      'harness.ts',
      'fixtures.json',
      'notes.test.md',
    ]) {
      writeFileSync(join(root, 'suite', name), '');
    }
    writeFileSync(join(root, 'suite', 'nested', 'deep.test.ts'), '');
    expect(discover(root, 'suite')).toEqual([
      'suite/a.test.ts',
      'suite/b.test.tsx',
      'suite/c_test.ts',
      'suite/d.spec.ts',
      'suite/e_spec.js',
      'suite/nested/deep.test.ts',
    ]);
  });

  it('finds the real suite, which is where the number in the header comes from', () => {
    expect(discover(process.cwd(), SUITE_DIR).length).toBeGreaterThan(300);
  });
});

describe('interleave', () => {
  const files = Array.from({ length: 50 }, (_, i) => `packages/server/test/f${i}.test.ts`);

  it('keeps every file, exactly once', () => {
    expect(interleave(files).slice().sort()).toEqual(files.slice().sort());
  });

  it('is the same order every time — a run must not depend on when it ran', () => {
    expect(interleave(files)).toEqual(interleave(files.slice().reverse()));
  });

  it('does not leave alphabetical neighbours adjacent', () => {
    // Why it exists: the slowest files in this suite are all `sse-*.test.ts`,
    // and sorted order puts them in one chunk.
    const order = interleave(files);
    const adjacent = order.filter((f, i) => {
      const n = (s: string) => Number(s.match(/f(\d+)/)?.[1]);
      return i > 0 && Math.abs((n(f) ?? 0) - (n(order[i - 1] ?? '') ?? 0)) === 1;
    });
    expect(adjacent.length).toBeLessThan(files.length / 3);
  });
});

describe('filterArgs', () => {
  it('keeps a filter written after a flag that takes no value', () => {
    // The bug: `--coverage` and `--bail` were treated as value-taking, so the
    // filter after them was read as their argument and silently dropped —
    // which runs the WHOLE suite when you asked for two files.
    expect(filterArgs(['--coverage', 'board'])).toEqual(['board']);
    expect(filterArgs(['--bail', 'board'])).toEqual(['board']);
  });

  it('does not mistake a flag’s value for a filter', () => {
    expect(filterArgs(['--jobs', '8', '--coverage-dir', '.coverage/server'])).toEqual([]);
    expect(filterArgs(['--shard', '1/4'])).toEqual([]);
  });

  it('reads the joined form too', () => {
    expect(filterArgs(['--jobs=8', 'board'])).toEqual(['board']);
  });
});

describe('printWhole', () => {
  // A slow reader on a real pipe, and a process that exits straight after.
  const bytesRead = (print: string): number => {
    const code = `import { printWhole } from '${join(REPO_ROOT, 'scripts/test-server.ts')}';
      const text = 'x'.repeat(2_000_000); ${print}; process.exit(0);`;
    const shell = '"$0" -e "$1" | (sleep 0.3; wc -c)';
    const ran = spawnSync('sh', ['-c', shell, 'bun', code], { encoding: 'utf8' });
    return Number(ran.stdout);
  };

  it('gets the whole text out before the runner exits', REAL_GIT, () => {
    expect(bytesRead('await printWhole(text)')).toBe(2_000_000);
    expect(bytesRead('process.stdout.write(text)')).toBeLessThan(2_000_000); // the control
  });
});

describe('pipeFiles', () => {
  it('finds a test that uses the named-pipe helper, directly or through another', () => {
    const graph = moduleGraph(
      memoryTree({
        'packages/server/test/fifo.ts': 'export const makeFifo = () => {};',
        'packages/server/test/wedge.ts': "import { makeFifo } from './fifo.ts';",
        'packages/server/test/alice.test.ts': "import { makeFifo } from './fifo.ts';",
        'packages/server/test/bob.test.ts': "import './wedge.ts';",
        'packages/server/test/harborlight.test.ts': "import 'bun:test';",
      }),
    );
    const tests = ['alice', 'bob', 'harborlight'].map((n) => `packages/server/test/${n}.test.ts`);
    expect([...pipeFiles(graph, tests)]).toEqual(tests.slice(0, 2));
  });
});

describe('planChunks', () => {
  const files = Array.from({ length: 100 }, (_, i) => `f${i}.ts`);

  it('decides the grouping before anything runs, not as workers grab', () => {
    // Which worker picks a chunk up may depend on machine speed. Which files
    // are in a chunk must not: each chunk is its own bun process, so a
    // timing-dependent split would run the same commit's tests in different
    // company on two runs, and a file that only passes beside (or apart from)
    // another would fail intermittently with nothing to say why.
    expect(planChunks(files, 4)).toEqual(planChunks(files, 4));
  });

  it('covers every file exactly once', () => {
    expect(planChunks(files, 8).flat().sort()).toEqual([...files].sort());
  });

  it('starts about two processes per job, not dozens', () => {
    // Every chunk loads the server again. A CI shard of 390 files used to
    // start 78 processes for eight jobs.
    const shard = Array.from({ length: 390 }, (_, i) => `s${i}.ts`);
    expect(planChunks(shard, 8)).toHaveLength(16);
  });

  it('gives a file that must run alone its own process, and still runs it once', () => {
    const plan = planChunks(files, 4, () => 1, new Set(['f3.ts', 'f9.ts', 'elsewhere.ts']));
    expect(plan.filter((c) => c.includes('f3.ts') || c.includes('f9.ts'))).toEqual([
      ['f3.ts'],
      ['f9.ts'],
    ]);
    expect(plan.flat().sort()).toEqual([...files].sort());
  });

  it('keeps one job from holding half the suite in one process', () => {
    expect(planChunks(files, 1)).toHaveLength(8);
  });

  it('balances on weight, so nobody is left holding a long tail', () => {
    const weight = (f: string) => (f === 'f7.ts' ? 12 : 1);
    const loads = planChunks(files, 4, weight).map((c) => c.reduce((sum, f) => sum + weight(f), 0));
    // 111 seconds over eight chunks: 13.9 each, and no chunk off by a file.
    expect(Math.max(...loads)).toBeLessThanOrEqual(14);
    expect(Math.min(...loads)).toBeGreaterThanOrEqual(13);
  });

  it('puts the heaviest chunk first, so it starts first', () => {
    const weight = (f: string) => (f === 'f7.ts' ? 500 : 1);
    expect(planChunks(files, 4, weight)[0]).toEqual(['f7.ts']);
  });

  it('never makes an empty chunk, which bun would read as the whole suite', () => {
    for (const n of [1, 2, 3, 7]) {
      const chunks = planChunks(files.slice(0, n), 8);
      expect(chunks).toHaveLength(n);
      expect(chunks.every((c) => c.length === 1)).toBe(true);
    }
  });

  it('is one chunk when there is one file', () => {
    expect(planChunks(['only.ts'], 8)).toEqual([['only.ts']]);
  });

  it('is empty for an empty suite rather than looping', () => {
    expect(planChunks([], 4)).toEqual([]);
  });
});

describe('mergeLcov', () => {
  const record = (file: string, hits: number) => `TN:\nSF:${file}\nDA:1,${hits}\nend_of_record\n`;

  it('keeps every chunk, not just the last one', () => {
    // The bug this is here for: one coverage directory per WORKER meant bun
    // overwrote it on every chunk, and the merge silently kept a fraction of
    // the suite. Two chunks in, two records out.
    const root = tmp();
    const dirs = ['chunk-1', 'chunk-2'].map((d) => join(root, d));
    dirs.forEach((d, i) => {
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, 'lcov.info'), record(`packages/server/src/f${i}.ts`, 1));
    });
    const out = join(root, 'merged');
    expect(mergeLcov(dirs, out)).toBe(2);
    const merged = readFileSync(join(out, 'lcov.info'), 'utf8');
    expect(merged).toContain('packages/server/src/f0.ts');
    expect(merged).toContain('packages/server/src/f1.ts');
  });

  it('writes one record per file, each line at its highest count across chunks', () => {
    // Every chunk reports every file it loaded, so concatenation repeated each
    // file once per chunk: 58,341 records for 1,155 files on one CI shard.
    const chunks = [
      'TN:\nSF:packages/server/src/a.ts\nFN:1,f\nDA:1,0\nDA:2,3\nLF:2\nLH:1\nend_of_record\n' +
        'SF:packages/server/src/b.ts\nDA:5,1\nend_of_record\n',
      'TN:\nSF:packages/server/src/a.ts\nDA:1,2\nDA:2,0\nDA:7,0\nend_of_record\n',
    ];
    const compact = compactLcov(chunks);
    expect(compact.match(/^SF:/gm)).toHaveLength(2);
    expect(compact).toBe(
      'SF:packages/server/src/a.ts\nDA:1,2\nDA:2,3\nDA:7,0\nLF:3\nLH:2\nend_of_record\n' +
        'SF:packages/server/src/b.ts\nDA:5,1\nLF:1\nLH:1\nend_of_record\n',
    );
    // What the coverage gate reads from it is what it read from the chunks.
    expect(parseLcov(compact)).toEqual(parseLcov(chunks.join('')));
  });

  it('is empty when no chunk reported anything', () => {
    expect(compactLcov([])).toBe('');
    expect(compactLcov(['TN:\n'])).toBe('');
  });

  it('counts only the chunks that actually produced one', () => {
    // The caller compares this count against the chunks it ran and fails on a
    // mismatch — a chunk that wrote no lcov must not merge as a silent zero.
    const root = tmp();
    const present = join(root, 'chunk-1');
    mkdirSync(present, { recursive: true });
    writeFileSync(join(present, 'lcov.info'), record('packages/server/src/a.ts', 1));
    expect(mergeLcov([present, join(root, 'chunk-2')], join(root, 'out'))).toBe(1);
  });
});
