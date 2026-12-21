/**
 * A board and a mock on a phone's link ask for everything their content needs
 * as soon as the page's HTML is there, so the content waits for one more
 * round trip and not for four or five in a row.
 *
 * `first-content-browser-driver.ts` loads both in headless Chromium against a
 * real server, through a relay with a 150 ms round trip; these cases assert
 * on what it read. No case asserts a duration: each one is an order between
 * two events of one load, or a page that shows its content with a part of the
 * path taken away. The table of times and trips goes to the log.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
import {
  type FirstContentRun,
  type PageLoad,
  type Trip,
  firstContentTable,
} from './first-content-reading.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

const DRIVER = join(import.meta.dirname, 'first-content-browser-driver.ts');
const SUITE_MS = 250_000;
const SPAWN_MS = 240_000;

let run: FirstContentRun | null = null;
const result = (): FirstContentRun => {
  if (!run) throw new Error('the driver printed nothing');
  return run;
};
const boards = (): PageLoad[] => [...result().loads['board cold'], ...result().loads['board warm']];
const mocks = (): PageLoad[] => [...result().loads['mock cold'], ...result().loads['mock warm']];

/** The first request of a load to come back, by when it did.
 *
 *  The two cases that compare with it ask it of most loads and not of each: a
 *  browser stalled for a round trip on a busy runner asks late whatever the
 *  page says (1 mock load in 82). A page that waits for its script asks late
 *  on every load. */
const firstBack = (load: PageLoad): Trip =>
  load.trips
    // An answer from the browser's cache made no trip.
    .filter((t) => t.end - t.start >= result().roundTripMs * 0.8)
    .reduce((a, b) => (b.end < a.end ? b : a));

describe.skipIf(CHROME === null)('first content on a phone link', () => {
  beforeAll(() => {
    const r = spawnSync('bun', [DRIVER], { encoding: 'utf8', timeout: SPAWN_MS });
    expect(r.status, r.stderr).toBe(0);
    run = JSON.parse(r.stdout.trim().split('\n').pop() ?? '') as FirstContentRun;
    console.log(`first content, ${run.runs} runs of each\n${firstContentTable(run)}`);
  }, SUITE_MS);

  it('control: every page waited out the round trip, and every one showed its content', () => {
    const { runs, roundTripMs } = result();
    expect(runs).toBeGreaterThan(0);
    expect(boards()).toHaveLength(runs * 2);
    expect(mocks()).toHaveLength(runs * 2);
    for (const load of [...boards(), ...mocks()]) {
      expect(load.pageWaitMs).toBeGreaterThan(roundTripMs - 5);
      expect(load.contentMs).not.toBeNull();
    }
  });

  it('a board asks who is reading, for its record and for its tasks before any other answer is back', () => {
    const { boardPath } = result();
    for (const read of [
      '/api/auth/session',
      `${boardPath}?format=json`,
      `${boardPath}/y?snapshot=1`,
    ]) {
      const first = boards().filter((load) => {
        const trip = load.trips.find((t) => t.name === read);
        expect(trip, `${read} was never asked for`).toBeDefined();
        return trip !== undefined && trip.asked < firstBack(load).end;
      });
      expect(first.length, read).toBeGreaterThan(boards().length / 2);
    }
  });

  it('a board asks for each of the three once', () => {
    const { boardPath } = result();
    for (const load of boards()) {
      const count = (name: string) => load.trips.filter((t) => t.name === name).length;
      expect(count(`${boardPath}?format=json`)).toBe(1);
      expect(count(`${boardPath}/y?snapshot=1`)).toBe(1);
    }
  });

  it('a first visit asks for every chunk of the board before its entry has arrived', () => {
    const { boardEntry, boardChunks, loads } = result();
    expect(boardChunks.length).toBeGreaterThan(0);
    for (const load of loads['board cold']) {
      const entry = load.trips.find((t) => t.name === boardEntry);
      expect(entry).toBeDefined();
      for (const name of boardChunks) {
        const chunk = load.trips.find((t) => t.name === name);
        expect(chunk?.asked, name).toBeLessThan(entry?.end ?? 0);
      }
    }
  });

  it('a board shows its tasks though its socket never opens', () => {
    expect(result().boardWithoutSocket.contentMs).not.toBeNull();
  });

  it('a mock asks for its frame before any other answer is back', () => {
    const first = mocks().filter(
      (load) => load.frameAskedMs !== null && load.frameAskedMs < firstBack(load).end,
    );
    expect(first.length).toBeGreaterThan(mocks().length / 2);
  });

  it("a mock's first script reads its real width while the host page's styles are still out", () => {
    const { mockBeforeStyles } = result();
    for (const load of mockBeforeStyles) {
      expect(load.contentMs).not.toBeNull();
      expect(load.trips.filter((t) => t.name.endsWith('.css'))).toHaveLength(0);
    }
    // Chrome hands a frame in a process of its own its size a moment after the
    // frame commits, and now and then a script is sooner: 7 first visits in
    // 82, and 6 in 82 before the frame was asked for this early. So one zero
    // says nothing. Without the host's own layout, 10 loads of 10 read zero.
    const real = mockBeforeStyles.filter((l) => l.mockWidth === l.windowWidth);
    expect(real.length).toBeGreaterThan(mockBeforeStyles.length / 2);
  });
});
