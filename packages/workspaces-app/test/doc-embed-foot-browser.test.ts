/**
 * The bar the corner buttons dock across the bottom of a doc page, for an ask
 * on one of the doc's threads, covers none of the doc: scrolled to its end,
 * the card at the foot of a tall `wide` embed has its buttons and its last
 * line clear of the bar and of the round corner buttons, at 1180x820, 430x932
 * and 390x844. The space the page gives back follows the bar on a page
 * already open, as the bar appears, grows and goes. A wide frame at 430 and
 * 390 spans the
 * screen less the editor's own side padding, and at 1180 is 1099px. On a
 * page with no doc.css (the whiteboard), the floating lead chat still sits
 * above the board nav bar.
 *
 * Read off the real doc page in a real browser against a real server.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
import type { FootReading, FootResult, Rect } from './doc-embed-foot-browser-driver.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

/** A doc bundle build, one launch and three tabs. */
const SUITE_MS = 200_000;
const SPAWN_MS = 180_000;
const CASE_MS = 60_000;

let r: FootResult;

const overlaps = (a: Rect, b: Rect): boolean =>
  a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

/** Every box the reader taps or reads is clear of the bar and the corner buttons. */
function expectClear(v: FootReading): void {
  for (const target of [...v.buttons, v.lastLine]) {
    expect(overlaps(target, v.strip), JSON.stringify({ target, strip: v.strip })).toBe(false);
    for (const button of v.corner) {
      expect(overlaps(target, button), JSON.stringify({ target, button })).toBe(false);
    }
  }
  // The scroll area ends where the bar starts, so nothing scrolls under it.
  expect(Math.abs(v.shellBottom - v.strip.top)).toBeLessThanOrEqual(1);
}

describe.skipIf(CHROME === null)("the doc's foot clears the docked ask", () => {
  beforeAll(() => {
    const run = spawnSync('bun', [join(import.meta.dirname, 'doc-embed-foot-browser-driver.ts')], {
      encoding: 'utf8',
      timeout: SPAWN_MS,
    });
    expect(run.status, run.stderr).toBe(0);
    r = JSON.parse(run.stdout.trim().split('\n').at(-1) ?? '') as FootResult;
  }, SUITE_MS);

  it(
    'keeps the embed card clear of the bar and the corner buttons at 1180x820',
    () => {
      expect(r.tablet.corner.length).toBeGreaterThan(0);
      expectClear(r.tablet);
    },
    CASE_MS,
  );

  it(
    'keeps the embed card clear of the bar and the corner buttons at 430x932 and 390x844',
    () => {
      for (const v of [r.phone, r.phone390]) {
        expect(v.corner.length).toBeGreaterThan(0);
        expectClear(v);
      }
    },
    CASE_MS,
  );

  it(
    'gives back the space the bar takes as it appears, grows and goes, with no reload',
    () => {
      const { before, shown, wrapped, gone } = r.live;
      expect(before.stripTop).toBeNull();
      expect(before.shellBottom).toBe(844);
      expect(shown.shellBottom).toBe(shown.stripTop);
      expect(wrapped.stripHeight).toBeGreaterThan(shown.stripHeight ?? 0);
      expect(wrapped.shellBottom).toBe(wrapped.stripTop);
      expect(gone.stripTop).toBeNull();
      expect(gone.shellBottom).toBe(844);
    },
    CASE_MS,
  );

  it(
    'spans the screen less the side padding at 430 and 390, and 1099px at 1180',
    () => {
      for (const phone of [r.phone, r.phone390]) {
        const frameW = phone.frame.right - phone.frame.left;
        // One pixel for the scroller's edge.
        expect(frameW).toBeGreaterThanOrEqual(phone.width - phone.padLeft - phone.padRight - 1);
        expect(phone.frame.left).toBeGreaterThanOrEqual(0);
        expect(phone.frame.right).toBeLessThanOrEqual(phone.width);
      }
      expect(Math.round(r.tablet.frame.right - r.tablet.frame.left)).toBe(1099);
    },
    CASE_MS,
  );

  it(
    'keeps the floating lead chat above the board nav bar on a page with no doc.css',
    () => {
      // 56px of nav bar and the button's own 16px gap.
      const { bottom, height } = r.floatNoDocCss;
      expect(bottom).toBe(height - 56 - 16);
    },
    CASE_MS,
  );
});
