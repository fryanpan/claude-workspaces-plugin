/**
 * An embed line that says `wide` spans the editor's full width, the comment
 * margin included, and the comment balloon that would sit beside it moves
 * below it; a line without `wide` keeps the text column's width. Read off the
 * real doc page in a real browser against a real server, at 1180x820 (as it
 * opens, in reading-width mode, and after the editor's layout class changes
 * with no resize), 1920x1080 and 430 wide.
 *
 * A tap on an embed far down a doc makes it answer to the pointer and leaves
 * the doc where it was, with an on-screen keyboard ready to open.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
import type { Box, WideEmbedReading, WideEmbedViewport } from './doc-wide-embed-browser-driver.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

/** A doc bundle build, one launch and ten tabs. */
const SUITE_MS = 200_000;
const SPAWN_MS = 180_000;
const CASE_MS = 60_000;

let r: WideEmbedReading;

/** Within a pixel: layout rounds sub-pixel edges. */
function expectSameBox(actual: Box, expected: Box): void {
  expect(Math.abs(actual.left - expected.left)).toBeLessThanOrEqual(1);
  expect(Math.abs(actual.width - expected.width)).toBeLessThanOrEqual(1);
}

/** The wide frame spans the margin too, and no balloon sits beside it. */
function expectOverMargin(v: WideEmbedViewport): void {
  expect(v.margin).not.toBeNull();
  const margin = v.margin as Box;
  expect(v.wideFrame.right).toBeGreaterThanOrEqual(margin.right - 1);
  expect(v.balloons.length).toBeGreaterThan(0);
  for (const b of v.balloons) {
    const overlaps = b.top < v.wideSpan.bottom && b.bottom > v.wideSpan.top;
    expect(overlaps, JSON.stringify({ balloon: b, frame: v.wideSpan })).toBe(false);
  }
}

describe.skipIf(CHROME === null)('a wide embed spans the doc area', () => {
  beforeAll(() => {
    const run = spawnSync('bun', [join(import.meta.dirname, 'doc-wide-embed-browser-driver.ts')], {
      encoding: 'utf8',
      timeout: SPAWN_MS,
    });
    expect(run.status, run.stderr).toBe(0);
    r = JSON.parse(run.stdout.trim().split('\n').at(-1) ?? '') as WideEmbedReading;
  }, SUITE_MS);

  it(
    'spans the full editor width at 1180x820, comment margin included, with no balloon beside it',
    () => {
      for (const v of [r.tablet, r.tabletReading]) {
        expectSameBox(v.wide, v.area);
        expectSameBox(v.wideFrame, v.area);
        expectOverMargin(v);
        // Wider than the text column by at least the 260px margin.
        expect(v.wide.width).toBeGreaterThanOrEqual(v.column.width + 260);
      }
    },
    CASE_MS,
  );

  it(
    'spans the full editor width at 1920x1080, past the 1200px column',
    () => {
      expectSameBox(r.laptop.wide, r.laptop.area);
      expectOverMargin(r.laptop);
      expect(r.laptop.column.width).toBeLessThanOrEqual(1200);
      expect(r.laptop.wide.width).toBeGreaterThan(1200);
    },
    CASE_MS,
  );

  it(
    'follows the layout when the editor switches from grid to block without a resize',
    () => {
      const v = r.tabletSwitched;
      // The column re-centred in the whole box, at the same width.
      expect(Math.abs(v.column.width - r.tabletReading.column.width)).toBeLessThanOrEqual(1);
      expect(v.column.left).not.toBeCloseTo(r.tabletReading.column.left, 0);
      expectSameBox(v.wide, v.area);
      expectSameBox(v.wideFrame, v.area);
    },
    CASE_MS,
  );

  it(
    'keeps the text column width without `wide`',
    () => {
      for (const v of [r.tablet, r.tabletReading, r.laptop, r.tabletSwitched, r.phone]) {
        expectSameBox(v.plain, v.column);
        expectSameBox(v.plainFrame, v.column);
      }
    },
    CASE_MS,
  );

  it(
    'stays within the screen at 430 wide',
    () => {
      const v = r.phone;
      expect(v.width).toBe(430);
      expect(v.wideFrame.left).toBeGreaterThanOrEqual(0);
      expect(v.wideFrame.right).toBeLessThanOrEqual(430);
      expect(v.scrollWidth).toBeLessThanOrEqual(430);
      expectSameBox(v.wide, v.area);
    },
    CASE_MS,
  );

  it(
    'a tap on an embed activates it and leaves the doc where it was',
    () => {
      // The control: this page can take focus from a tap, and does on prose.
      expect(r.proseTap.docFocused, JSON.stringify(r.proseTap)).toBe(true);
      for (const [name, tap] of Object.entries(r.taps)) {
        const seen = `${name} ${JSON.stringify(tap)}`;
        expect(tap.before, seen).toBeGreaterThan(400);
        expect(tap.active, seen).toBe(true);
        expect(tap.after, seen).toBe(tap.before);
        expect(tap.docFocused, seen).toBe(false);
      }
    },
    CASE_MS,
  );
});
