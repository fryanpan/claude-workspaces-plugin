/**
 * Four spoken answers back to back on one open doc page all play, in order,
 * whole (Bryan, 4 Nov: "your voice answers are not playing").
 *
 * `lead-chat-voice-burst-browser-driver.ts` drives a real server and the real
 * bundles for one way at one size; these cases assert on its JSON, which it
 * reads from the page's own audio graph. The two sizes run side by side:
 * nearly all of each is the answers playing in real time.
 *
 * One test file per way (`lead-chat-voice-burst-{quiet,slow,talking}-browser.test.ts`),
 * not one file for all three: the three ways in one driver run took 98-114s
 * on CI, and vitest runs a file's suites one after the other, so that file
 * alone set the slowest browser shard's time. As three files the shards run
 * them side by side.
 */
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
// Types only: importing a value would run the driver in this process.
import type { BurstCase, BurstRun } from './lead-chat-voice-burst-browser-driver.ts';
import type { BurstWay } from './lead-chat-voice-burst-ways.ts';
import { sideBySide } from './side-by-side-drivers.ts';

const DRIVER = join(import.meta.dirname, 'lead-chat-voice-burst-browser-driver.ts');
const SUITE_MS = 300_000;
const SPAWN_MS = 290_000;
/** The audio clock's rounding between one chunk's end and the next's start. */
const CLOCK_SLACK_S = 0.001;

const name = (c: BurstCase): string => `${c.way} at ${c.width}`;

/**
 * The cases for one way. `chrome` is the caller's `chromeForSuite()`: the
 * call stays in each test file, because that call is how
 * `scripts/vitest-sequencer.ts` knows a file launches a browser.
 */
export function describeBurst(chrome: string | null, way: BurstWay): void {
  describe.skipIf(chrome === null)(`four spoken answers back to back, ${way}`, () => {
    let run: BurstRun | null = null;
    const result = (): BurstRun => {
      if (!run) throw new Error('the driver printed nothing');
      return run;
    };

    beforeAll(async () => {
      const sizes = [
        [way, '1180'],
        [way, '430'],
      ];
      const runs = await sideBySide<BurstRun>(DRIVER, sizes, SPAWN_MS);
      run = {
        chunksPerAnswer: runs[0]?.chunksPerAnswer ?? 0,
        cases: runs.flatMap((r) => r.cases),
      };
    }, SUITE_MS);

    it('runs at both sizes, with four delivered answers inside two seconds', () => {
      const r = result();
      expect(r.cases.map(name)).toEqual([`${way} at 1180`, `${way} at 430`]);
      for (const c of r.cases) {
        expect(c.delivered, name(c)).toEqual([true, true, true, true]);
        expect(c.sentWithinMs, name(c)).toBeLessThan(2000);
      }
    });

    it('plays every answer whole, in the order sent', () => {
      const r = result();
      for (const c of r.cases) {
        const order = [...c.chunks].sort((a, b) => a.at - b.at).map((x) => x.answer);
        expect(order, name(c)).toEqual(
          [1, 2, 3, 4].flatMap((n) => Array(r.chunksPerAnswer).fill(n)),
        );
        expect(
          c.chunks.filter((x) => !x.ended || x.stopped),
          name(c),
        ).toEqual([]);
      }
    });

    it('never plays two answers over each other', () => {
      for (const c of result().cases) {
        const rows = [...c.chunks].sort((a, b) => a.at - b.at);
        for (const [i, row] of rows.entries()) {
          const next = rows[i + 1];
          if (next) {
            expect(next.at, `${name(c)} chunk ${i}`).toBeGreaterThanOrEqual(
              row.at + row.seconds - CLOCK_SLACK_S,
            );
          }
        }
      }
    });

    it('listens again once the last answer has played', () => {
      for (const c of result().cases) expect(c.listensAgain, name(c)).toBe(true);
    });
  });
}
