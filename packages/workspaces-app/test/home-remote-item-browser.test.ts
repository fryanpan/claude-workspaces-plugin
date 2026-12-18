/**
 * A review item another server holds, opened from Home in a real browser
 * while that server answers nothing: the question, the detail and the options
 * are there all the same, at 1180x820 and at 430 wide, from the goal view and
 * from "On other servers". Then typed words survive a redraw of the list, and
 * the row leaves Home only when the other server confirms the answer.
 *
 * `packages/server/test/home-remote-item-browser-driver.ts` does the reading.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
// Types only: importing a value would run the driver in this process.
import type { HomeRemoteItemReading } from '../../server/test/home-remote-item-browser-driver.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();
const DRIVER = join(import.meta.dirname, '../../server/test/home-remote-item-browser-driver.ts');
/** A client build, one launch and one page load. */
const SUITE_MS = 180_000;
const SPAWN_MS = 170_000;

let r: HomeRemoteItemReading;

describe.skipIf(CHROME === null)('an item on a server that answers nothing', () => {
  beforeAll(() => {
    const run = spawnSync('bun', [DRIVER], { encoding: 'utf8', timeout: SPAWN_MS });
    expect(run.status, run.stderr).toBe(0);
    r = JSON.parse(run.stdout.trim().split('\n').at(-1) ?? '') as HomeRemoteItemReading;
  }, SUITE_MS);

  it('opens on Home with its question, detail and options, from either list', () => {
    for (const at of [r.wide, r.narrow]) {
      expect(at.ranked).toMatchObject({
        title: 'Ship Friday or Monday?',
        options: ['Friday', 'Monday'],
        link: 'https://riverbend.harborlight.test/workspaces/w-riverbend?task=t-1',
        homeShown: false,
      });
      expect(at.ranked.body).toContain('Friday reaches more readers.');
      expect(at.listed).toMatchObject({
        title: 'Read the tide summary',
        link: 'https://riverbend.harborlight.test/workspaces/w-riverbend?task=t-2',
      });
      expect(at.listed.body).toContain('Two gauges disagree by a metre.');
    }
    // Nothing was even asked of the other server.
    expect(r.askedWhileOpening).toBe(0);
    expect(r.errors).toEqual([]);
  }, 60_000);

  it('fits the width, with every control a tap target', () => {
    for (const [at, width] of [
      [r.wide, 1180],
      [r.narrow, 430],
    ] as const) {
      for (const card of [at.ranked, at.listed]) {
        expect(card.innerWidth).toBe(width);
        expect(card.scrollWidth).toBe(width);
      }
    }
    for (const card of [r.narrow.ranked, r.narrow.listed]) {
      expect(card.smallestTarget).toBeGreaterThanOrEqual(44);
    }
  }, 60_000);

  it('keeps typed words through a redraw of the list', () => {
    expect(r.typedAfterRedraw).toContain('Trust the north gauge');
  }, 60_000);

  it('is called sent, and leaves Home, only once the other server confirms', () => {
    expect(r.sending).toMatchObject({ status: 'Sending…', rowOnHome: true, cardOpen: true });
    expect(r.sent).toMatchObject({ rowOnHome: false, cardOpen: false, homeShown: true });
  }, 60_000);
});
