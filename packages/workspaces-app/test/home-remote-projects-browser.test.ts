/**
 * Boards on other servers in Home's project list, on an open page in a real
 * browser: the list changes in place as a board moves, stops answering and
 * comes back, and no row changes size or overflows at 1180x820 or 430 wide.
 *
 * `packages/server/test/home-remote-projects-browser-driver.ts` does the
 * reading. What each row says in every other case is
 * `packages/server/test/home-remote-projects.test.ts`.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
// Types only: importing a value would run the driver in this process.
import type {
  HomeRemoteProjectsReading,
  ListReading,
} from '../../server/test/home-remote-projects-browser-driver.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();
const DRIVER = join(
  import.meta.dirname,
  '../../server/test/home-remote-projects-browser-driver.ts',
);
/** A client build, one launch and one page load. */
const SUITE_MS = 180_000;
const SPAWN_MS = 170_000;

let r: HomeRemoteProjectsReading;
const said = (l: ListReading) => l.rows.map((row) => [row.name, row.when]);

describe.skipIf(CHROME === null)('boards on other servers on an open Home', () => {
  beforeAll(() => {
    const run = spawnSync('bun', [DRIVER], { encoding: 'utf8', timeout: SPAWN_MS });
    expect(run.status, run.stderr).toBe(0);
    r = JSON.parse(run.stdout.trim().split('\n').at(-1) ?? '') as HomeRemoteProjectsReading;
  }, SUITE_MS);

  it('lists them after the board here, each linked to its own address', () => {
    expect(said(r.wide.loaded)).toEqual([
      ['Harborlight', 'just now'],
      ['Riverbend', '3 hr ago'],
      ['Saltmarsh', '1 day ago'],
    ]);
    expect(r.wide.loaded.rows.map((row) => row.href).slice(1)).toEqual([
      'https://riverbend.harborlight.test/workspaces/w-riverbend/home',
      'https://saltmarsh.harborlight.test/workspaces/w-saltmarsh/home',
    ]);
  }, 60_000);

  it('changes the row in place, says when it may be old, and recovers, with no reload', () => {
    const riverbend = (l: ListReading) => l.rows.find((row) => row.name === 'Riverbend')?.when;
    expect(riverbend(r.wide.changed)).toBe('2 hr ago');
    expect(riverbend(r.wide.down)).toBe('2 hr ago, may be out of date');
    expect(riverbend(r.wide.back)).toBe('2 hr ago');
    expect(r.samePage).toBe(true);
    expect(r.errors).toEqual([]);
  }, 60_000);

  it('keeps every row the same size in every state, with nothing overflowing', () => {
    const sizes = [r.wide, r.narrow];
    for (const states of sizes) {
      const lists = Object.values(states) as ListReading[];
      const boxes = lists.flatMap((l) =>
        l.rows.map((row) => `${row.left}/${row.width}/${row.height}`),
      );
      expect(new Set(boxes).size).toBe(1);
      for (const l of lists) {
        expect(l.rows).toHaveLength(3);
        expect(l.scrollWidth).toBe(l.innerWidth);
        for (const row of l.rows) {
          expect(row.textRight).toBeLessThanOrEqual(row.left + row.width);
          // A row is a tap target (design-mobile.md).
          expect(row.height).toBeGreaterThanOrEqual(44);
        }
      }
    }
    expect(r.wide.down.innerWidth).toBe(1180);
    expect(r.narrow.down.innerWidth).toBe(430);
  }, 60_000);
});
