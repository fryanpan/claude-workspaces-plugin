/**
 * A reader who leaves a doc and comes back is put back on the line they were
 * reading, even when images and frames above that line size themselves after
 * the doc's text has painted.
 *
 * `doc-scroll-return-browser-driver.ts` does it in headless Chromium at
 * 1180x820 against a real server and the real doc bundle, three ways: a
 * reload, the browser's back from the board, and the in-app back from another
 * doc. Before `doc/scroll-return.ts` every one of them came back to the doc's
 * title at scrollTop 0.
 */
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
import type { Held, ReturnReading, Returns } from './doc-scroll-return-browser-driver.ts';
import { sideBySide } from './side-by-side-drivers.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

/** A doc bundle build, one launch, four loads of the doc. */
const SUITE_MS = 200_000;
const SPAWN_MS = 190_000;
const CASE_MS = 60_000;
/** How far the line may sit from where it was left, in CSS pixels. */
const PX = 4;

let run: (Returns & Held) | null = null;
const result = (): Returns & Held => {
  if (!run) throw new Error('the driver printed nothing');
  return run;
};

function expectSameLine(r: ReturnReading): void {
  // The control: the reader really was part way down, not at the title.
  expect(r.left.scrollTop).toBeGreaterThan(1000);
  expect(r.left.text).not.toBe('Harborlight trip notes');
  expect(r.back.text).toBe(r.left.text);
  expect(Math.abs(r.back.offset - r.left.offset)).toBeLessThanOrEqual(PX);
}

describe.skipIf(CHROME === null)('coming back to a doc with late-sizing content', () => {
  beforeAll(async () => {
    const driver = join(import.meta.dirname, 'doc-scroll-return-browser-driver.ts');
    const runs = await sideBySide<Partial<Returns & Held>>(
      driver,
      [['returns'], ['held']],
      SPAWN_MS,
    );
    run = Object.assign({}, ...runs) as Returns & Held;
  }, SUITE_MS);

  it(
    'control: the images were still loading when the text painted',
    () => {
      expect(result().reload.lateAtFirstPaint).toBeGreaterThan(0);
      expect(result().browserBack.lateAtFirstPaint).toBeGreaterThan(0);
    },
    CASE_MS,
  );

  it('a reload comes back to the same line', () => expectSameLine(result().reload), CASE_MS);

  it(
    "the browser's back from the board comes back to the same line",
    () => expectSameLine(result().browserBack),
    CASE_MS,
  );

  it(
    'the in-app back from another doc comes back to the same line',
    () => expectSameLine(result().inAppBack),
    CASE_MS,
  );

  it(
    'a reload the moment the scroll stops keeps a line parked part way down',
    () => {
      const r = result().fastReload;
      // The control: the line was not at the pane's top edge.
      expect(r.left.offset).toBeGreaterThan(20);
      expectSameLine(r);
    },
    CASE_MS,
  );

  it(
    'a scroll the page makes while the line is held is not pulled back',
    () => {
      const r = result().movedWhilePinned;
      // The control: the scroll really did move off the restored line.
      expect(r.left.text).not.toContain('section 11 opens');
      expect(r.lateAtFirstPaint).toBeGreaterThan(0);
      expectSameLine(r);
    },
    CASE_MS,
  );
});
