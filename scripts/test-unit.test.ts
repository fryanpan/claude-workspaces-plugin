/**
 * The fast lane's arithmetic. What could go wrong without a red run is "ran
 * less than you think", so the output reader and the comparison come first.
 * The trap itself is tested in packages/server/test/unit-preload.test.ts.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  availableMemoryMb,
  compareRun,
  listCount,
  parseArgs,
  processCount,
  readOutput,
} from './test-unit.ts';
import { loadUnitTable, saveUnitTable, unitWeight } from './unit-table.ts';

describe('readOutput', () => {
  it('reads the files and counts, as bun prints them in CI and at a terminal', () => {
    const told = readOutput(
      [
        'bun test v1.3.10',
        '::group::packages/server/test/alice.test.ts:',
        '(pass) opens [4.00ms]',
        '##[endgroup]',
        'packages/server/test/bob.test.ts:',
        '(skip) waits',
        ' 1 pass',
        ' 1 skip',
        ' 0 fail',
        ' 2 expect() calls',
      ].join('\n'),
    );
    expect(told).toEqual({
      files: ['packages/server/test/alice.test.ts', 'packages/server/test/bob.test.ts'],
      pass: 1,
      skip: 1,
      fail: 0,
    });
  });

  it('does not take a path in a message for a file that ran', () => {
    expect(readOutput('error in packages/server/test/alice.test.ts:4').files).toEqual([]);
  });
});

describe('compareRun', () => {
  it('is clean only when the two sets are the same', () => {
    expect(compareRun(['a', 'b'], ['b', 'a'])).toEqual({ missing: [], extra: [] });
    expect(compareRun(['a', 'b'], ['b', 'c'])).toEqual({ missing: ['a'], extra: ['c'] });
  });
});

describe('processCount', () => {
  it('is one per core with memory to spare, fewer without, and never none', () => {
    expect(processCount(10, 64_000)).toBe(10);
    expect(processCount(10, 3_100)).toBe(3);
    expect(processCount(10, 200)).toBe(1);
    expect(processCount(4, Number.POSITIVE_INFINITY)).toBe(4);
  });
});

describe('listCount', () => {
  it('starts one process per worker until a list would be too long for memory', () => {
    expect(listCount(200, 4)).toBe(4);
    expect(listCount(241, 4)).toBe(8);
    expect(listCount(1150, 10)).toBe(20);
    expect(listCount(3, 10)).toBe(10);
  });
});

describe('availableMemoryMb', () => {
  it('reads vm_stat in its own page size, inactive pages included', () => {
    const text = [
      'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
      'Pages free:                                     6400.',
      'Pages active:                                 230000.',
      'Pages inactive:                                64000.',
      'Pages speculative:                                 0.',
      'Pages purgeable:                                   0.',
    ].join('\n');
    expect(availableMemoryMb(text)).toBe(1100);
  });

  it('reads /proc/meminfo, and says null for neither', () => {
    expect(availableMemoryMb('MemFree: 1 kB\nMemAvailable:   2048000 kB\n')).toBe(2000);
    expect(availableMemoryMb('')).toBeNull();
  });
});

describe('parseArgs', () => {
  const parse = (...argv: string[]) => parseArgs(argv, (s) => s === 'HEAD~3');

  it('compares with main unless a commit follows --changed', () => {
    expect(parse('--changed').changed).toBe('origin/main');
    expect(parse('--changed', 'HEAD~3')).toMatchObject({ changed: 'HEAD~3', filters: [] });
    expect(parse('--changed', 'board')).toMatchObject({
      changed: 'origin/main',
      filters: ['board'],
    });
  });

  it('reads one process count or a sweep of them', () => {
    expect(parse('--processes', '16', 'doc')).toMatchObject({ processes: [16], filters: ['doc'] });
    expect(parse('--sweep=4,8').processes).toEqual([4, 8]);
    expect(parse('doc').processes).toBeNull();
  });

  it('refuses a count that is not one, and a flag it does not know', () => {
    expect(() => parse('--processes', 'many')).toThrow(/whole number/);
    expect(() => parse('--processes')).toThrow(/whole number/);
    expect(() => parse('--coverage')).toThrow(/unknown flag/);
  });
});

describe('the table', () => {
  it('keeps its rows sorted through a write, and weighs a new file at the median', () => {
    const dir = mkdtempSync(join(tmpdir(), 'unit-table-'));
    try {
      const path = join(dir, 'table.json');
      const starts = { 'b.test.ts': 'git' };
      saveUnitTable({ unmeasured: 0, seconds: { c: 3, a: 1, b: 2 }, starts }, path);
      const table = loadUnitTable(path);
      expect(Object.keys(table.seconds)).toEqual(['a', 'b', 'c']);
      expect(table.starts).toEqual(starts);
      expect(unitWeight(table, 'c')).toBe(3);
      expect(unitWeight(table, 'never seen')).toBe(2);
      writeFileSync(path, 'not json');
      expect(loadUnitTable(path).seconds).toEqual({});
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
