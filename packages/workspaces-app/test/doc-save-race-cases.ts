/**
 * A slow device reloads an offline doc inside the 800ms the copy's full save
 * waits: the words typed just before survive the reload and reach the server
 * exactly once. `doc-save-race-browser-driver.ts` does it in headless
 * Chromium against a real server and the real doc bundle, for one part;
 * these cases assert on the JSON it prints.
 *
 * One test file per part (`doc-save-race-tries-browser.test.ts`,
 * `doc-save-race-identity-browser.test.ts`), not one file for all of it: the
 * whole run took 69-78s on CI and set the slowest browser shard's time by
 * itself. The five tries are divided between the parts
 * (`doc-save-race-parts.ts`), and each part asserts every one of its own
 * tries landed inside the window; the other cases moved whole.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { PERSIST_DELAY_MS } from '../src/doc-cache.ts';
import type { IdentityChange, SaveRaceRun } from './doc-save-race-browser-reading.ts';
import { DOC_SAVE_RACE_PARTS, type DocSaveRacePart } from './doc-save-race-parts.ts';

const DRIVER = join(import.meta.dirname, 'doc-save-race-browser-driver.ts');
/** Two bundle builds, one launch, and per attempt a cut, a slowed reload and
 *  a server boot: above the driver's own watchdog for its capped attempts. */
const SUITE_MS = 470_000;
const SPAWN_MS = 460_000;

/** A part's run: the identity fields are on the `identity` part's alone. */
type Run = SaveRaceRun & Partial<IdentityChange>;

/**
 * The cases for one part. `chrome` is the caller's `chromeForSuite()`: the
 * call stays in each test file, because that call is how
 * `scripts/vitest-sequencer.ts` knows a file launches a browser.
 */
export function describeDocSaveRace(chrome: string | null, part: DocSaveRacePart): void {
  /** The tries this part's driver needs inside the window. Fewer, once its
   *  attempts are used up, fails the case below. */
  const TRIES = DOC_SAVE_RACE_PARTS[part].tries;

  describe.skipIf(chrome === null)(
    `an offline doc reloaded right after typing on a slow CPU, ${part}`,
    () => {
      let run: Run | null = null;
      const result = (): Run => {
        if (!run) throw new Error('the driver printed nothing');
        return run;
      };

      beforeAll(() => {
        const r = spawnSync('bun', [DRIVER, part], { encoding: 'utf8', timeout: SPAWN_MS });
        expect(r.status, r.stderr).toBe(0);
        run = JSON.parse(r.stdout.trim().split('\n').pop() ?? '') as Run;
      }, SUITE_MS);

      it('every cut was real: the probe that reached the server online failed offline', () => {
        const { probeOnline, probesOffline, tries } = result();
        expect(probeOnline).toBe('reached');
        expect(probesOffline.length).toBeGreaterThan(tries.length);
        expect(probesOffline.every((p) => p === 'failed')).toBe(true);
      });

      it('every try reloaded inside the save window at some slowdown, words on screen', () => {
        // The precondition of the race, not a speed claim: a reload after the
        // full save would pass with the bug still in place, so a try outside the
        // window is run again slowed less, and only tries inside it count.
        const { tries, cpuSlowdown } = result();
        expect(cpuSlowdown).toBe(25);
        const inside = tries.filter((t) => t.inWindow);
        expect(inside).toHaveLength(TRIES);
        for (const t of inside) {
          expect(t.onScreenBeforeReload, t.words).toBe(true);
          expect(t.typedToReloadMs, t.words).toBeLessThan(PERSIST_DELAY_MS);
        }
      });

      it('the words survive the offline reload, every try inside the window', () => {
        const lost = result().tries.filter((t) => t.inWindow && !t.shownAfterReload);
        expect(lost.map((t) => `${t.words} at ${t.cpuSlowdown}x`)).toEqual([]);
      });

      it('once online the words reach the file exactly once, and were not there while offline', () => {
        for (const t of result().tries) {
          // Where else the words were, for a count that is wrong.
          const where = `${t.words} ${JSON.stringify(t.missing ?? {}, null, 1)}`;
          expect(t.inFileWhileOffline, t.words).toBe(0);
          // Never twice, inside the window or not; once, for every try that counts.
          expect(t.inFileAfterOnline, where).toBeLessThanOrEqual(1);
          if (t.inWindow) expect(t.inFileAfterOnline, where).toBe(1);
        }
      });

      if (!DOC_SAVE_RACE_PARTS[part].identity) return;

      it('a session answering as somebody else clears the copy and its appended edits', () => {
        const {
          appendedBeforeIdentityChange,
          appendedAfterIdentityChange,
          oldCopyAfterIdentityChange,
        } = result();
        // The control: the edits were in the copy before the change.
        expect(appendedBeforeIdentityChange).toBeGreaterThan(0);
        expect(appendedAfterIdentityChange).toBe(0);
        expect(oldCopyAfterIdentityChange).toBe(false);
      });
    },
  );
}
