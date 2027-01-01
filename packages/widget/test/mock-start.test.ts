/**
 * A large mock can be commented on before its pictures are in, in a real
 * browser against a real server whose answer stops at the picture's first
 * bytes. Once it is let through, the page is the one in the mock's file.
 *
 * `mock-start-driver.ts` drives the page; this file asserts on what it read.
 *
 * audit: no-text — the driver measures a running browser and server.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
import type { Reading } from './mock-start-driver.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

const DRIVER = join(import.meta.dirname, 'mock-start-driver.ts');
const SUITE_MS = 180_000;
const SPAWN_MS = 170_000;
const PICTURE = { whole: true, width: 400, height: 300 };

let reading: Reading;

describe.skipIf(CHROME === null)('a large mock on a slow link', () => {
  beforeAll(() => {
    const out = spawnSync('bun', [DRIVER], {
      encoding: 'utf8',
      timeout: SPAWN_MS,
      env: process.env,
    });
    expect(out.status, out.stderr).toBe(0);
    reading = JSON.parse(out.stdout.trim().split('\n').pop() ?? '') as Reading;
  }, SUITE_MS);

  it('takes a comment while its picture is still on the way', () => {
    // The control: the page was still arriving when the comment was posted.
    expect(reading.held.state).toBe('loading');
    expect(reading.held.controls).toBe(true);
    expect(reading.held.posted?.text).toBe('Saltmarsh ferry should be first');
    expect(reading.held.posted?.on).toContain('Riverbend ferries');
  });

  it('keeps the place of the picture, so nothing moves when it lands', () => {
    expect(reading.held.seen?.picture).toEqual({ ...PICTURE, whole: false });
    expect(reading.held.seen?.below).toBe(reading.after.below);
  });

  it("ends as the mock's file has it", () => {
    expect(reading.after.picture).toEqual(PICTURE);
    expect(reading.leftover).toEqual([]);
  });

  it('shows the next round whole', () => {
    expect(reading.nextRound.picture).toEqual(PICTURE);
  });

  it('reports when it could be commented on, and when all of it was in', () => {
    const { msToContent, msToFrameParsed } = reading.report;
    expect(typeof msToContent).toBe('number');
    expect(typeof msToFrameParsed).toBe('number');
    expect(msToContent as number).toBeLessThan(msToFrameParsed as number);
  });

  it('does not call a mock that draws itself once parsed content before it has', () => {
    expect(reading.drawn.heading).toBe('Saltmarsh tides');
    const { msToContent, msToFrameParsed } = reading.drawn.report;
    expect(typeof msToContent).toBe('number');
    expect(msToContent).toBe(msToFrameParsed);
  });
});
