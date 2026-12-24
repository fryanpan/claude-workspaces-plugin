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
    console.log(r.stderr);
    expect(r.status, r.stderr).toBe(0);
    run = JSON.parse(r.stdout.trim().split('\n').pop() ?? '') as BoardCopyRun;
    console.log(boardCopyTable(run));
  }, 250_000);

  // Counts, not every load: in a measured sweep one load of about a hundred
  // showed its tasks with no sync seen on the socket the driver reads.
  it('control: the socket opened while the copy was still arriving, and the tasks showed', () => {
    const loads = loadsOf('copy sent');
    expect(loads.filter(socketFirst).length).toBeGreaterThan(loads.length / 2);
    for (const arm of ['copy sent', 'copy refused', 'copy stalled'] as const) {
      const shown = loadsOf(arm).filter((l) => l.tasksMs !== null);
      expect(shown.length, arm).toBeGreaterThan(loadsOf(arm).length / 2);
    }
    // Without the copy, the socket is what brings the whole doc.
    const whole = loadsOf('copy refused').filter((l) => sentWhole(l, result().docBytes));
    expect(whole.length).toBeGreaterThan(loadsOf('copy refused').length / 2);
  });

  it('is sent its doc once: the socket brings only what changed since the copy', () => {
    const loads = loadsOf('copy sent').filter(socketFirst);
    const twice = loads.filter((l) => sentWhole(l, result().docBytes));
    // One stalled runner may lose a load's copy; dropping it loses every one.
    expect(twice.length).toBeLessThan(loads.length / 2);
  });

  it('says in its load report what became of the copy', () => {
    const said = (arm: CopyArm, word: string) =>
      loadsOf(arm).filter((l) => l.report?.earlyCopy === word).length / loadsOf(arm).length;
    expect(said('copy sent', 'used')).toBeGreaterThan(0.5);
    expect(said('copy refused', 'failed')).toBeGreaterThan(0.5);
    expect(said('copy stalled', 'stalled')).toBeGreaterThan(0.5);
  });
});
