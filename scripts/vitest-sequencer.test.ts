/**
 * The browser-gate signal and the table key the duration sequencer uses.
 * The split and the order themselves are `vitest-shard.test.ts`.
 *
 * audit: no-text — the reader is injected; nothing here reads a source file.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TestSpecification, Vitest } from 'vitest/node';
import {
  DurationSequencer,
  callsBrowserGate,
  inWorkerOrder,
  kindFromEnv,
  kindOf,
  specKey,
} from './vitest-sequencer.ts';

describe('specKey', () => {
  it('is the project and the repo-relative path', () => {
    expect(specKey('dom', '/repo', '/repo/packages/widget/test/a.test.ts')).toBe(
      'dom:packages/widget/test/a.test.ts',
    );
  });

  it('is the same row whether the file shares a worker or has its own', () => {
    expect(specKey('dom-alone', '/repo', '/repo/a.test.ts')).toBe('dom:a.test.ts');
  });
});

describe('inWorkerOrder', () => {
  const asIs = (group: readonly string[]) => [...group];
  const project = (file: string) => file.split(':')[0] ?? '';

  it('starts the files with their own worker, then each sharing project in one run', () => {
    const files = ['node:1', 'dom:1', 'dom-alone:1', 'node:2', 'dom:2', 'node-alone:1'];
    expect(inWorkerOrder(files, project, asIs, asIs)).toEqual([
      'dom-alone:1',
      'node-alone:1',
      'dom:1',
      'dom:2',
      'node:1',
      'node:2',
    ]);
  });
});

describe('the order of a run', () => {
  afterEach(() => vi.unstubAllEnvs());

  // Names the duration table has no row for, so every file weighs the same.
  const files = Array.from(
    { length: 20 },
    (_, i) =>
      ({
        project: { name: 'dom' },
        moduleId: `/repo/f${i}.test.ts`,
      }) as unknown as TestSpecification,
  );
  const order = async (ci: string, seed?: number) => {
    vi.stubEnv('CI', ci);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const ctx = { config: { root: '/repo', sequence: { seed } } } as unknown as Vitest;
    return (await new DurationSequencer(ctx).sort(files)).map((file) => file.moduleId);
  };

  it('repeats off CI the order CI drew, given its seed', async () => {
    expect(await order('', 42)).toEqual(await order('true', 42));
    expect(await order('', 42)).not.toEqual(await order('', 43));
  });

  it('is the same every time off CI without a seed', async () => {
    expect(await order('')).toEqual(await order(''));
    expect(await order('', 42)).not.toEqual(await order(''));
  });
});

describe('kindOf', () => {
  it('puts a file that calls the gate in the browser shards', () => {
    expect(kindOf('packages/x/test/a-browser.test.ts', true)).toBe('browser');
  });

  it('puts a file listed as launching Chrome ungated in the browser shards', () => {
    expect(kindOf('scripts/chrome-orphans.test.ts', false)).toBe('browser');
  });

  it('puts every other file in the unit shards — the control', () => {
    expect(kindOf('packages/x/test/a.test.ts', false)).toBe('unit');
  });
});

describe('kindFromEnv', () => {
  it('is null when unset, so a local run keeps every file', () => {
    expect(kindFromEnv(undefined)).toBeNull();
    expect(kindFromEnv('')).toBeNull();
  });

  it('accepts the two kinds and refuses a typo rather than running nothing', () => {
    expect(kindFromEnv('browser')).toBe('browser');
    expect(kindFromEnv('unit')).toBe('unit');
    expect(() => kindFromEnv('browsers')).toThrow();
  });
});

describe('callsBrowserGate', () => {
  const text: Record<string, string> = {
    gated: "const CHROME = chromeForSuite();\ndescribe.skipIf(CHROME === null)('x', () => {});",
    named: "// see chromeForSuite in scripts/browser-tests.ts\nit('x', () => {});",
    plain: "it('x', () => {});",
  };
  const read = (p: string) => {
    const t = text[p];
    if (t === undefined) throw new Error(`ENOENT ${p}`);
    return t;
  };

  it('is true for a file that calls the gate', () => {
    expect(callsBrowserGate('gated', read)).toBe(true);
  });

  it('is false for a file that only names it, or never mentions it', () => {
    expect(callsBrowserGate('named', read)).toBe(false);
    expect(callsBrowserGate('plain', read)).toBe(false);
  });

  it('is false, not a throw, for a file it cannot read', () => {
    expect(callsBrowserGate('missing', read)).toBe(false);
  });
});
