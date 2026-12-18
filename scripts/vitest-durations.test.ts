/**
 * Reading per-file times out of a CI log, and the table built from them.
 *
 * audit: no-text — the log is inline; nothing here reads a source file.
 */
import { describe, expect, it } from 'vitest';
import {
  buildTable,
  columnOf,
  keepExisting,
  median,
  mergeRuns,
  parseDurations,
  upperQuartile,
} from './vitest-durations.ts';

const ESC = String.fromCharCode(27);
const PREFIX = 'client (1)\tTest (client + unit)\t2026-11-14T14:35:57.4077992Z ';

describe('parseDurations', () => {
  it('reads the time vitest prints for each file, in ms or s, with or without colour', () => {
    const log = [
      `${PREFIX} ^[[32m✓^[[39m ^[[30m^[[45m dom ^[[49m^[[39m packages/widget/test/a.test.ts ^[[2m(14 tests)^[[22m^[[33m 95492^[[2mms^[[22m^[[39m`,
      `${PREFIX} ${ESC}[32m✓${ESC}[39m  node  scripts/b.test.ts (2 tests) 4ms`,
      `${PREFIX} ✓  node  scripts/c.test.ts (3 tests) 1.5s`,
      `${PREFIX} ↓  node  scripts/d.test.ts (2 tests | 2 skipped)`,
      `${PREFIX}      ✓ a slow case inside a file  1011ms`,
      `${PREFIX}  Test Files  158 passed (158)`,
    ].join('\n');
    expect(parseDurations(log)).toEqual({
      'dom:packages/widget/test/a.test.ts': 95.5,
      'node:scripts/b.test.ts': 0,
      'node:scripts/c.test.ts': 1.5,
      'node:scripts/d.test.ts': 0,
    });
  });

  it('reads nothing from a log with no file lines — the control', () => {
    expect(parseDurations(`${PREFIX} Run bun run test:vitest\n`)).toEqual({});
  });
});

describe('buildTable', () => {
  it('guesses high for an unmeasured browser file and at the median for any other', () => {
    const table = buildTable(
      { 'dom:w': 10, 'dom:x': 40, 'dom:y': 20, 'dom:z': 30, 'node:p': 1, 'node:q': 3 },
      (k) => k.startsWith('dom:'),
    );
    expect(table.unmeasured).toEqual({ browser: 30, other: 2 });
    expect(Object.keys(table.seconds)).toEqual([
      'dom:w',
      'dom:x',
      'dom:y',
      'dom:z',
      'node:p',
      'node:q',
    ]);
  });

  it('has a default of zero for an empty kind', () => {
    expect(median([])).toBe(0);
    expect(upperQuartile([])).toBe(0);
  });
});

describe('columnOf', () => {
  it('keeps the core-mode jobs out of the usual times, and other jobs out of both', () => {
    expect(columnOf('client (3)')).toBe('seconds');
    expect(columnOf('client-browser (3)')).toBe('seconds');
    expect(columnOf('client-browser-core (3)')).toBe('coreSeconds');
    expect(columnOf('server (3)')).toBeNull();
  });
});

describe('keepExisting', () => {
  it('drops the row of a file that is no longer in the tree', () => {
    const rows = { 'dom:packages/a.test.ts': 4, 'dom:packages/split.test.ts': 60 };
    expect(keepExisting(rows, (p) => p === 'packages/a.test.ts')).toEqual({
      'dom:packages/a.test.ts': 4,
    });
  });
});

describe('mergeRuns', () => {
  it('takes each file’s median across runs, and keeps a file only some runs measured', () => {
    expect(
      mergeRuns([
        { 'dom:x': 40, 'dom:y': 10 },
        { 'dom:x': 60, 'dom:y': 12 },
        { 'dom:x': 50, 'node:z': 2 },
      ]),
    ).toEqual({ 'dom:x': 50, 'dom:y': 11, 'node:z': 2 });
  });
});
