/**
 * `scripts/unit-durations.json`: what the fast lane has learned from running.
 *
 * `seconds` is each file's wall time in the lane, its imports included; the
 * runner packs its processes from it. A file with no row gets `unmeasured`.
 * `starts` names the files a run saw start a program through the code under
 * test, which no reading of the test's own text can show, with the program.
 *
 * `bun scripts/test-unit.ts --record` writes both. A stale `seconds` packs
 * less evenly and drops nothing. A missing `starts` row fails the lane.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface UnitTable {
  unmeasured: number;
  seconds: Record<string, number>;
  starts: Record<string, string>;
}

export const UNIT_TABLE_FILE = join(dirname(fileURLToPath(import.meta.url)), 'unit-durations.json');

export function loadUnitTable(path = UNIT_TABLE_FILE): UnitTable {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<UnitTable>;
    return {
      unmeasured: raw.unmeasured ?? 0.1,
      seconds: raw.seconds ?? {},
      starts: raw.starts ?? {},
    };
  } catch (err) {
    console.warn(`no usable table at ${path} (${String(err)}); processes will be uneven.`);
    return { unmeasured: 0.1, seconds: {}, starts: {} };
  }
}

export function unitWeight(table: UnitTable, file: string): number {
  return table.seconds[file] ?? table.unmeasured;
}

export function saveUnitTable(table: UnitTable, path = UNIT_TABLE_FILE): void {
  const sorted = <T>(rows: Record<string, T>): Record<string, T> =>
    Object.fromEntries(Object.entries(rows).sort(([a], [b]) => (a < b ? -1 : 1)));
  const times = Object.values(table.seconds).sort((a, b) => a - b);
  const next: UnitTable = {
    unmeasured: times[Math.floor(times.length / 2)] ?? table.unmeasured,
    seconds: sorted(table.seconds),
    starts: sorted(table.starts),
  };
  writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`);
}
