import { describe, expect, it } from 'vitest';
import { memoryTree, moduleGraph } from './module-graph.ts';
import { affectedTests } from './test-changed.ts';
import { cacheFolder, changesEverything, namedReads, workerCount } from './vitest-fast.ts';
import { clientFiles } from './vitest-files.ts';

describe('how many workers', () => {
  it('is one per core when memory is plentiful', () => {
    expect(workerCount(10, 64_000, 900)).toBe(10);
  });

  it('falls to what free memory holds, and never below one', () => {
    const tight = workerCount(10, 5_000, 900);
    expect(tight).toBeGreaterThan(0);
    expect(tight).toBeLessThan(10);
    expect(workerCount(10, 300, 900)).toBe(1);
  });

  it('starts no worker that would have no file', () => {
    expect(workerCount(10, 64_000, 2)).toBe(2);
  });
});

describe('the caches a run may read', () => {
  const tree: Record<string, string> = {
    'bun.lock': 'a',
    'tsconfig.json': 'b',
    'tsconfig.base.json': 'c',
    'vitest.config.ts': 'd',
    'package.json': 'e',
    // A cached module names what each import resolved to, which this decides.
    'packages/core/package.json': 'f',
    'templates/signin/tsconfig.json': 'g',
  };
  const folder = (over: Record<string, string> = {}, node = 'v24.0.0') => {
    const now = { ...tree, ...over };
    return cacheFolder(Object.keys(now), (p) => now[p] ?? '', node);
  };

  it('are the same ones while nothing that shapes them changed', () => {
    expect(folder()).toBe(folder());
    expect(folder({ 'README.md': 'new words' })).toBe(folder());
  });

  it('are new ones after a change to any file that shapes them, or to node', () => {
    const names = [
      folder(),
      folder({}, 'v25.0.0'),
      ...Object.keys(tree).map((p) => folder({ [p]: 'changed' })),
    ];
    expect(new Set(names).size).toBe(names.length);
  });
});

describe('--changed', () => {
  it('runs everything for a change to what every test goes through', () => {
    expect(changesEverything(['docs/a.md', 'vitest.setup.ts'])).toBe('vitest.setup.ts');
    expect(changesEverything(['scripts/vitest-isolation.ts'])).toBe('scripts/vitest-isolation.ts');
  });

  it('leaves any other change to the module graph', () => {
    expect(changesEverything(['packages/core/src/thread.ts', 'scripts/vitest-fast.ts'])).toBeNull();
  });

  it('runs a test that starts a script when a module that script imports changes', () => {
    const test = 'scripts/tide.test.ts';
    const hit = (text: string) =>
      affectedTests(
        moduleGraph(
          namedReads(
            memoryTree({
              [test]: text,
              'scripts/tide.ts': "import { score } from './score.ts';",
              'scripts/score.ts': '',
            }),
          ),
        ),
        [test],
        ['scripts/score.ts'],
      ).files;
    expect(hit("spawnSync('bun', [join(HERE, 'tide.ts')]);")).toEqual([test]);
    expect(hit("spawnSync('bun', ['scripts/tide.ts']);")).toEqual([test]);
    expect(hit("spawnSync('bun', ['scripts/other.ts']);")).toEqual([]);
  });

  describe('for a test that installs the app stylesheets', () => {
    const styled = 'packages/workspaces-app/test/band.test.ts';
    const harness = 'packages/workspaces-app/test/css-harness.ts';
    const hit = (harnessText: string, changed: string) =>
      affectedTests(
        moduleGraph(
          namedReads(
            memoryTree({
              [styled]: "import { probe } from './css-harness.ts';",
              [harness]: harnessText,
            }),
          ),
        ),
        [styled],
        [changed],
      ).files;
    const byName = [
      "const SRC = resolve(import.meta.dirname, '../src');",
      // audit: not-source — a line of a made-up harness; nothing here is read from disk
      "readFileSync(resolve(SRC, 'board.css'));",
    ].join('\n');

    it('runs it when a sheet or the harness changes, and not for other files', () => {
      expect(hit(byName, 'packages/workspaces-app/src/board.css')).toEqual([styled]);
      expect(hit(byName, harness)).toEqual([styled]);
      expect(hit(byName, 'docs/a.md')).toEqual([]);
    });

    it('runs it on every diff once the harness lists a folder', () => {
      expect(hit(`${byName}\nreaddirSync(SRC);`, 'docs/a.md')).toEqual([styled]);
    });
  });
});

describe('which files run', () => {
  it('counts every file once, and tells the ones that drive Chrome apart', () => {
    const { unit, browser } = clientFiles(`${import.meta.dirname}/..`);
    expect(new Set([...unit, ...browser]).size).toBe(unit.length + browser.length);
    expect(unit).toContain('scripts/vitest-fast.test.ts');
    expect(browser).toContain('scripts/chrome-orphans.test.ts');
    expect(unit.some((f) => f.startsWith('packages/server/'))).toBe(false);
    expect(unit.some((f) => f.startsWith('templates/design-kit/'))).toBe(false);
  });
});
