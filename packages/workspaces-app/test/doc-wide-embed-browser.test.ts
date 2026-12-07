/**
 * An embed line that says `wide` spans the doc's content area; one that does
 * not keeps the text column's width. Read off the real doc page in a real
 * browser against a real server, at the tablet and phone sizes.
 *
 * The content area stops at the comment margin, so at 1180x820 as the page
 * opens the column already fills it and both embeds match. The cases that
 * tell the two apart are the ones where the column is narrower than the area:
 * reading-width mode and a 1920px screen, where the 1200px ceiling binds.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
import type { Box, WideEmbedReading } from './doc-wide-embed-browser-driver.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

/** A doc bundle build, one launch and four tabs. */
const SUITE_MS = 200_000;
const SPAWN_MS = 180_000;
const CASE_MS = 60_000;

let r: WideEmbedReading;

/** Within a pixel: layout rounds sub-pixel edges. */
function expectSameBox(actual: Box, expected: Box): void {
  expect(Math.abs(actual.left - expected.left)).toBeLessThanOrEqual(1);
  expect(Math.abs(actual.width - expected.width)).toBeLessThanOrEqual(1);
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
    'spans the full doc area at 1180x820, frame included',
    () => {
      for (const v of [r.tablet, r.tabletReading]) {
        expectSameBox(v.wide, v.area);
        expectSameBox(v.wideFrame, v.area);
      }
      // Where the column is narrower than the area, the wide frame is wider than it.
      expect(r.tabletReading.wide.width).toBeGreaterThan(r.tabletReading.column.width + 100);
    },
    CASE_MS,
  );

  it(
    'spans the full doc area at 1920x1080, past the 1200px column',
    () => {
      expectSameBox(r.laptop.wide, r.laptop.area);
      expect(r.laptop.column.width).toBeLessThanOrEqual(1200);
      expect(r.laptop.wide.width).toBeGreaterThan(1200);
    },
    CASE_MS,
  );

  it(
    'keeps the text column width without `wide`',
    () => {
      for (const v of [r.tablet, r.tabletReading, r.laptop, r.phone]) {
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
});
