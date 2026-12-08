/**
 * A bound doc's image named by a `../` path inside the doc's root shows on
 * the real doc page, in a real browser, against a real server: the page sends
 * the climb as `?up=<n>`, the server answers 200, and the picture decodes.
 * The same doc's image two folders up, above its git checkout, is refused
 * every time it is asked for and never decodes — so the first case cannot
 * pass by the server serving any `../` path at all.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
import type { ImageClimbReading } from './doc-image-climb-browser-driver.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

/** A doc bundle build, one launch and one page load; above the driver's own 230s guard. */
const SUITE_MS = 260_000;
const SPAWN_MS = 240_000;
const CASE_MS = 60_000;

let r: ImageClimbReading;

describe.skipIf(CHROME === null)('a ../ image inside the doc root shows on the doc page', () => {
  beforeAll(() => {
    const run = spawnSync('bun', [join(import.meta.dirname, 'doc-image-climb-browser-driver.ts')], {
      encoding: 'utf8',
      timeout: SPAWN_MS,
    });
    expect(run.status, run.stderr).toBe(0);
    r = JSON.parse(run.stdout.trim().split('\n').at(-1) ?? '') as ImageClimbReading;
  }, SUITE_MS);

  it(
    'asks for the image one folder up with ?up=1',
    () => {
      expect(new URL(r.inside.src, 'http://x').searchParams.get('up')).toBe('1');
    },
    CASE_MS,
  );

  it(
    'loads it with HTTP 200 and decodes it',
    () => {
      // The page may ask twice: once on first paint, again once `?v=<mtime>` is known.
      expect(r.inside.statuses.length).toBeGreaterThanOrEqual(1);
      expect(r.inside.statuses.filter((s) => s !== 200)).toEqual([]);
      expect(r.inside.decoded).toBe(true);
      expect(r.inside.natural).toBe(r.insideFileWidth);
    },
    CASE_MS,
  );

  it(
    'refuses an image above the git checkout every time it is asked for',
    () => {
      expect(new URL(r.outside.src, 'http://x').searchParams.get('up')).toBe('2');
      expect(r.outside.statuses.length).toBeGreaterThanOrEqual(2);
      expect(r.outside.statuses.filter((s) => s === 200)).toEqual([]);
      expect(r.outside.decoded).toBe(false);
      expect(r.outside.natural).toBe(0);
    },
    CASE_MS,
  );
});
