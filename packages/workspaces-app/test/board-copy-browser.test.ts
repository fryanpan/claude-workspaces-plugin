/**
 * A board whose doc is about 180 KB compressed keeps the early copy its page
 * asked for, though the socket opens while that copy is still arriving.
 *
 * `board-copy-browser-driver.ts` loads it in headless Chromium on a link slow
 * enough that the socket opens first. No case asserts a duration.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
import {
  type BoardCopyLoad,
  type BoardCopyRun,
  type CopyArm,
  boardCopyTable,
  sentWhole,
  socketFirst,
} from './board-copy-reading.ts';

const CHROME = chromeForSuite();
const DRIVER = join(import.meta.dirname, 'board-copy-browser-driver.ts');

let run: BoardCopyRun | null = null;
const result = (): BoardCopyRun => {
  if (!run) throw new Error('the driver printed nothing');
  return run;
};
const loadsOf = (arm: CopyArm): BoardCopyLoad[] =>
  result()
    .groups.filter((g) => g.arm === arm)
    .flatMap((g) => g.loads);

describe.skipIf(CHROME === null)('a large board on a slow link', () => {
  beforeAll(() => {
    const r = spawnSync('bun', [DRIVER], { encoding: 'utf8', timeout: 240_000 });
    expect(r.status, r.stderr).toBe(0);
    run = JSON.parse(r.stdout.trim().split('\n').pop() ?? '') as BoardCopyRun;
    console.log(boardCopyTable(run));
  }, 250_000);

  it('control: the socket opened while the copy was still arriving, and every load showed the tasks', () => {
    const loads = loadsOf('copy sent');
    expect(loads.filter(socketFirst).length).toBeGreaterThan(loads.length / 2);
    for (const arm of ['copy sent', 'copy refused', 'copy stalled'] as const) {
      expect(loadsOf(arm).length, arm).toBeGreaterThan(0);
      for (const load of loadsOf(arm)) expect(load.tasksMs, arm).not.toBeNull();
    }
    // Without the copy, the socket is what brings the whole doc.
    for (const load of loadsOf('copy refused')) {
      expect(sentWhole(load, result().docBytes)).toBe(true);
    }
  });

  it('is sent its doc once: the socket brings only what changed since the copy', () => {
    const loads = loadsOf('copy sent').filter(socketFirst);
    const twice = loads.filter((l) => sentWhole(l, result().docBytes));
    // One stalled runner may lose a load's copy; dropping it loses every one.
    expect(twice.length).toBeLessThan(loads.length / 2);
  });

  it('says in its load report what became of the copy', () => {
    const said = (arm: CopyArm) => loadsOf(arm).map((l) => l.report?.earlyCopy);
    const used = said('copy sent').filter((word) => word === 'used');
    expect(used.length).toBeGreaterThan(loadsOf('copy sent').length / 2);
    expect(new Set(said('copy refused'))).toEqual(new Set(['failed']));
    expect(new Set(said('copy stalled'))).toEqual(new Set(['stalled']));
  });
});
