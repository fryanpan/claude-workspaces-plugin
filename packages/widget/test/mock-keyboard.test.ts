/**
 * The comment box on a full-screen mock stays on the part of the screen the
 * reader can see when the host page's visual viewport shrinks — as a phone's
 * keyboard shrinks it.
 *
 * `mock-keyboard-driver.ts` serves a mock that cannot scroll (body at the
 * frame's height, a map canvas and an aside) from a real board server into
 * headless Chromium at phone size, opens the comment box on the map, shrinks
 * the host's visual viewport and reports where the box is.
 *
 * audit: no-text — the driver reads a running page; nothing here reads a
 * source file, a bundle or a stylesheet.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
// Types only: importing a value would run the driver in this process.
import type { Box, Reading } from './mock-keyboard-driver.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

const DRIVER = join(import.meta.dirname, 'mock-keyboard-driver.ts');
const SUITE_MS = 120_000;
const SPAWN_MS = 110_000;

/** How far `inner` reaches past `outer` on each side, in px; zeros when inside. */
const overhang = (inner: Box, outer: Box): Box => [
  Math.max(0, outer[0] - inner[0]),
  Math.max(0, outer[1] - inner[1]),
  Math.max(0, inner[2] - outer[2]),
  Math.max(0, inner[3] - outer[3]),
];

let reading: Reading;

describe.skipIf(CHROME === null)('the comment box on a mock under a phone keyboard', () => {
  beforeAll(() => {
    const r = spawnSync('bun', [DRIVER], { encoding: 'utf8', timeout: SPAWN_MS });
    expect(r.status, r.stderr).toBe(0);
    const last = r.stdout.trim().split('\n').at(-1) ?? '';
    reading = JSON.parse(last) as Reading;
  }, SUITE_MS);

  it('CONTROL: the box was open and on screen before the screen shrank', () => {
    expect(reading.full.scale).toBe(1);
    expect(reading.full.card[3] - reading.full.card[1]).toBeGreaterThan(0);
    expect(overhang(reading.full.card, reading.full.screen)).toEqual([0, 0, 0, 0]);
  });

  it('CONTROL: the screen did shrink, and the box no longer fits where it was', () => {
    expect(reading.shrunk.scale).toBe(2);
    const s = reading.shrunk.screen;
    expect(s[3] - s[1]).toBeLessThan(reading.full.screen[3] - reading.full.screen[1]);
    expect(overhang(reading.full.card, s)).not.toEqual([0, 0, 0, 0]);
  });

  it('keeps the whole box inside the shrunken screen', () => {
    expect(overhang(reading.shrunk.card, reading.shrunk.screen)).toEqual([0, 0, 0, 0]);
  });
});
