/**
 * A key typed into a doc with live maps and a hundred threads costs the page
 * only the edit: it rewrites none of the page's chrome, and the corner
 * buttons' widget does not hit-test the page for its bottom bar.
 *
 * Before, every key rewrote the save-state words and class, the open-thread
 * count, the off-screen pills and their strips with the values they already
 * held. Each rewrite is a DOM mutation, and the widget answered every one with
 * three `elementsFromPoint` calls (a forced layout) and, for a rewritten
 * text node, a re-render of its threads: about six hit-tests and three style
 * recalculations per key, the largest single piece of a key's script.
 *
 * Read off the real doc page in a real browser against a real server, as
 * counts, not times.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
import type { TypingReading } from './doc-typing-cost-browser-driver.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

/** A doc bundle build, a hundred threads filed, one launch, one tab. */
const SUITE_MS = 200_000;
const SPAWN_MS = 180_000;
const CASE_MS = 60_000;
const KEYS = 30;

let r: TypingReading;

describe.skipIf(CHROME === null)('typing into a doc with maps and a hundred threads', () => {
  beforeAll(() => {
    const run = spawnSync(
      'bun',
      [join(import.meta.dirname, 'doc-typing-cost-browser-driver.ts'), '--keys', String(KEYS)],
      { encoding: 'utf8', timeout: SPAWN_MS },
    );
    expect(run.status, run.stderr).toBe(0);
    r = JSON.parse(run.stdout.trim().split('\n').at(-1) ?? '') as TypingReading;
  }, SUITE_MS);

  it(
    'types the keys with the docked ask on screen',
    () => {
      expect(r.typed).toBe(true);
      expect(r.dock).toBe(true);
    },
    CASE_MS,
  );

  it(
    'does not hit-test the page for its bottom bar on every key',
    () => {
      // A few for the changes the burst really makes (the save state turning
      // dirty, a pill appearing); before, about six per key.
      expect(r.hitTests, JSON.stringify(r.mutations)).toBeLessThan(KEYS / 2);
    },
    CASE_MS,
  );

  it(
    "rewrites none of the page's chrome per key",
    () => {
      // The margin cards are placed once after the first edit, one style
      // write per open thread; everything else may change a few times in the
      // burst, never once a key.
      for (const [what, count] of r.mutations) {
        if (what === 'attributes:style div.thread') continue;
        expect(count, what).toBeLessThanOrEqual(5);
      }
    },
    CASE_MS,
  );

  it(
    "does not re-render the corner widget's threads on every key",
    () => {
      expect(r.threadRenders, JSON.stringify(r.mutations)).toBeLessThanOrEqual(5);
    },
    CASE_MS,
  );
});
