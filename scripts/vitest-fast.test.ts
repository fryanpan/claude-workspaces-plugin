import { describe, expect, it } from 'vitest';
import { cacheFolder, changesEverything, workerCount } from './vitest-fast.ts';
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
  };
  const folder = (over: Record<string, string> = {}, node = 'v24.0.0') =>
    cacheFolder((p) => ({ ...tree, ...over })[p] ?? '', node);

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
