/**
 * One press of the comment button is one comment. After it is posted nothing
 * of commenting is left on the page and the page's own buttons work, at
 * 1180x820 and 430x932.
 *
 * Commenting used to be a mode that stayed on after a post: the cursor, the
 * prompt and a saved card were still there, and the next press on the page
 * opened another composer instead of doing what the page does.
 *
 * `one-comment-browser-driver.ts` drives a real server and the real bundles;
 * these cases assert on its JSON.
 *
 * audit: no-text — the driver measures a running browser; nothing here reads
 * a source file, a bundle or a stylesheet.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
// Types only: importing a value would run the driver in this process.
import type { Reading } from './one-comment-browser-driver.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

const DRIVER = join(import.meta.dirname, 'one-comment-browser-driver.ts');
const SUITE_MS = 220_000;
const SPAWN_MS = 210_000;
const WORDS = 'Say which berth this books';

let readings: Reading[] = [];
const at = (width: number): Reading => {
  const r = readings.find((x) => x.width === width);
  if (!r) throw new Error(`no reading at ${width}`);
  return r;
};

describe.skipIf(CHROME === null)('one press of the button is one comment', () => {
  beforeAll(() => {
    const r = spawnSync('bun', [DRIVER], { encoding: 'utf8', timeout: SPAWN_MS, env: process.env });
    expect(r.status, r.stderr).toBe(0);
    readings = JSON.parse(r.stdout.trim().split('\n').pop() ?? '') as Reading[];
  }, SUITE_MS);

  for (const width of [1180, 430]) {
    it(`at ${width}, picking shows the cue and no composer`, () => {
      const { idle, picking } = at(width);
      expect(picking).toMatchObject({ armed: true, cue: true, composers: 0 });
      expect(picking.cursor, 'the pointer says so too').not.toBe(idle.cursor);
    });

    it(`at ${width}, the pick leaves one focused composer and the page its presses`, () => {
      const { writing, pressedWriting } = at(width);
      expect(writing).toMatchObject({ armed: false, cue: false, composers: 1, typing: WORDS });
      expect(writing.heard, "the pick itself is not the page's").toEqual({ book: 0, tide: 0 });
      expect(pressedWriting.heard).toEqual({ book: 0, tide: 1 });
      expect(pressedWriting.composers).toBe(1);
    });

    it(`at ${width}, after the post only the pin is new, and a press is the page's`, () => {
      const { idle, posted, pressedAfter, stored } = at(width);
      expect(stored).toEqual([WORDS]);
      expect(posted).toEqual({ ...idle, pins: 1, heard: { book: 0, tide: 1 } });
      expect(pressedAfter).toEqual({ ...posted, heard: { book: 0, tide: 2 } });
    });
  }
});
