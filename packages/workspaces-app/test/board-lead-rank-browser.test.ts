/**
 * A board's queue, in a real browser against a real server: the board lead's
 * ranked items first, in rank order, then the item marked `blocks`, then the
 * rest in the board's own order. A rank set while the page is open reaches
 * it without a reload.
 *
 * `packages/server/test/board-lead-rank-browser-driver.ts` seeds one board
 * with four asks, ranks them through `POST /api/review-queue/rank` with the
 * board lead's token, and reads the Home queue's row titles at 1180x820.
 *
 * audit: no-text — the driver reads a running server and page; nothing here
 * reads a source file, a bundle or a stylesheet.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
// Types only: importing a value would run the driver in this process.
import type { BoardLeadRankReading } from '../../server/test/board-lead-rank-browser-driver.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

const DRIVER = join(import.meta.dirname, '../../server/test/board-lead-rank-browser-driver.ts');
/** A client build, one launch and two page loads. */
const SUITE_MS = 180_000;
const SPAWN_MS = 170_000;

const PLAIN_FIRST = 'Does the Harborlight timetable read right?';
const BLOCKING = 'Which Saltmarsh tide source counts?';
const RANKED_SECOND = 'Is the Riverbend ferry chart right?';
const RANKED_FIRST = 'Which Harborlight logo goes on the cover?';

let r: BoardLeadRankReading;

describe.skipIf(CHROME === null)("a board lead's ranks on the board's queue", () => {
  beforeAll(() => {
    const run = spawnSync('bun', [DRIVER], { encoding: 'utf8', timeout: SPAWN_MS });
    expect(run.status, run.stderr).toBe(0);
    r = JSON.parse(run.stdout.trim().split('\n').at(-1) ?? '') as BoardLeadRankReading;
  }, SUITE_MS);

  it('CONTROL: unranked, the blocking ask leads and the rest keep the board order', () => {
    expect(r.unranked).toEqual([BLOCKING, PLAIN_FIRST, RANKED_SECOND, RANKED_FIRST]);
  });

  it('shows the ranked items first, in rank order, then the blocking item', () => {
    expect(r.ranked).toEqual([RANKED_FIRST, RANKED_SECOND, BLOCKING, PLAIN_FIRST]);
  });

  it('a rank set while the page is open reaches it without a reload', () => {
    expect(r.live).toEqual([RANKED_FIRST, RANKED_SECOND, PLAIN_FIRST, BLOCKING]);
  });

  it('the page threw nothing', () => {
    expect(r.errors).toEqual([]);
  });
});
