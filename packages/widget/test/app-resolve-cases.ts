/**
 * A thread resolved by an agent leaves an attached app's page that is already
 * open, in both frames the board hands out, and after the page's connection
 * goes away and comes back.
 *
 * `app-resolve-driver.ts` runs a board server, a dev server and headless
 * Chromium, with a forwarder between the browser and the board. The cases
 * here assert on what it read. They live with the widget's browser cases
 * because the browser gate opens only on the CI steps that run this package.
 *
 * One test file per frame (`app-resolve-opaque.test.ts`,
 * `app-resolve-frame-host.test.ts`), not one file for both: each frame's
 * run took about 48s on CI, and vitest runs a file's suites one after the
 * other. As one file it was a 95s floor under whichever client shard drew it;
 * as two, the shards can run them side by side.
 *
 * Within a file, two drivers side by side: the silent-socket arm waits out
 * most of `READ_MS` doing nothing, and the other five take about 18s. One
 * after the other they took 47-85s on CI and set the slowest shard's time.
 *
 * audit: no-text — the driver reads a running page; nothing here reads a
 * source file, a bundle or a stylesheet.
 */
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
// Types only: importing a value would run the driver in this process.
import type { Arm, ArmSet, Arms } from './app-resolve-driver.ts';

const DRIVER = join(import.meta.dirname, 'app-resolve-driver.ts');
const SUITE_MS = 170_000;
const SPAWN_MS = 165_000;

const ARMS: [string, keyof Arms][] = [
  ['on a healthy connection', 'live'],
  ['with the comment list open', 'panel'],
  ['after the frame reloaded', 'reloaded'],
  ['after every connection is cut and returns', 'closed'],
  ['after the connection goes silent and the page wakes', 'woken'],
  ['after the connection goes silent with no event at all', 'silent'],
];

interface DriverRun {
  frameOrigin: string | null;
  arms: Partial<Arms>;
}

/** One driver process, awaited rather than blocked on so two run at once. */
function drive(frame: string, set: ArmSet): Promise<DriverRun> {
  return new Promise((resolve, reject) => {
    const child = spawn('bun', [DRIVER, frame, set], { timeout: SPAWN_MS });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => {
      stdout += d;
    });
    child.stderr.setEncoding('utf8').on('data', (d: string) => {
      stderr += d;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(JSON.parse(stdout.trim().split('\n').at(-1) ?? '') as DriverRun);
      else reject(new Error(`the ${set} driver exited ${code}:\n${stderr}`));
    });
  });
}

/**
 * The cases for one frame. `chrome` is the caller's `chromeForSuite()`: the
 * call stays in each test file, because that call is how
 * `scripts/vitest-sequencer.ts` knows a file launches a browser.
 */
export function describeResolve(chrome: string | null, frame: 'opaque' | 'frame-host'): void {
  describe.skipIf(chrome === null)(`a resolve on an open app page, in the ${frame} frame`, () => {
    let runs: DriverRun[] = [];

    beforeAll(async () => {
      runs = await Promise.all([drive(frame, 'told'), drive(frame, 'silent')]);
    }, SUITE_MS);

    it('ran in the frame it names', () => {
      expect(runs.map((r) => r.frameOrigin?.includes('frames.localhost'))).toEqual([
        frame === 'frame-host',
        frame === 'frame-host',
      ]);
    });

    it.each(ARMS)('leaves the page %s, with no reload', (_what, arm) => {
      const seen: Arm | undefined = runs.map((r) => r.arms[arm]).find((a) => a !== undefined);
      if (!seen) throw new Error(`no driver played the ${arm} arm`);
      expect(seen.shownBefore, JSON.stringify(seen)).toBe(true);
      expect(seen.left, JSON.stringify(seen)).toBe(true);
      expect(seen.sameDocument, JSON.stringify(seen)).toBe(true);
    });
  });
}
