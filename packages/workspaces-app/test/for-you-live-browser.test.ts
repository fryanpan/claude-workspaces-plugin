/**
 * "For you" on Home is live, one list, and each row leaves as the tags design
 * says (part 1). `for-you-live-browser-driver.ts` drives a real server and
 * headless Chromium at 1180x820 and 430x932; these cases read its JSON. The
 * server's rules for each row are `packages/server/test/for-you-tags.test.ts`.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
// Types only: importing a value would run the driver in this process.
import type { ForYouLiveReading } from './for-you-live-browser-driver.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();
const DRIVER = join(import.meta.dirname, 'for-you-live-browser-driver.ts');

let r: ForYouLiveReading;

describe.skipIf(CHROME === null)('For you, on a Home page already open', () => {
  beforeAll(() => {
    const run = spawnSync('bun', [DRIVER], { encoding: 'utf8', timeout: 170_000 });
    expect(run.status, run.stderr).toBe(0);
    r = JSON.parse(run.stdout.trim().split('\n').at(-1) ?? '') as ForYouLiveReading;
    process.stderr.write(
      `[for-you-live] tag drawn after ${r.tagMs}ms at 1180, ${r.narrow.tagMs}ms at 430\n`,
    );
  }, 180_000);

  it('lists asks, then tags, then replies, as one list with no headers', () => {
    expect(r.first.map((x) => x.kind)).toEqual(['ask', 'tag', 'reply']);
    expect(r.oneList).toBe(true);
  }, 60_000);

  it('draws a new tag on the open page without a reload', () => {
    expect(r.tagMs).toBeGreaterThanOrEqual(0);
    expect(r.samePage).toBe(true);
  }, 60_000);

  it('takes a reply row off once it is opened, and a tag row too', () => {
    expect(r.afterReplyOpened.some((x) => x.kind === 'reply')).toBe(false);
    expect(r.seen.tagOffBoth).toBe(true);
  }, 60_000);

  it('clears the opened tag on a second open tab, and a new reply brings it back there', () => {
    process.stderr.write(
      `[for-you-live] second tab cleared ${r.otherTab.clearMs}ms after the first\n`,
    );
    expect(r.seen.tagOffBoth).toBe(true);
    // The panel the tap opened shows every thread on its task, so it marks them all.
    expect(r.seen.siblingGone).toBe(true);
    expect(r.seen.backWithReply).toBe(true);
  }, 60_000);

  it('opening a task panel, not a Home row, takes its tag off a second open tab', () => {
    expect(r.seen.panelTagOff).toBe(true);
    // Only that panel's threads: the first task's returned tag is still up.
    expect(r.seen.otherTaskKept).toBe(true);
  }, 60_000);

  it('fits 430 wide: a new tag arrives, every row fits, nothing scrolls sideways', () => {
    expect(r.narrow.rows.some((x) => x.kind === 'tag')).toBe(true);
    expect(r.narrow.rows.every((x) => x.fits)).toBe(true);
    expect(r.narrow.sideways).toBe(false);
  }, 60_000);

  it('the page threw nothing', () => {
    expect(r.errors).toEqual([]);
  }, 60_000);
});
