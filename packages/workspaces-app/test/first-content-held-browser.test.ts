/**
 * A board and a mock on a phone's link show their content with a part of the
 * path taken away: the board's socket never opens, and the mock's host page is
 * never answered for its stylesheets.
 *
 * `first-content-browser-driver.ts` loads both in headless Chromium against a
 * real server, through a relay with a 150 ms round trip. What order a whole
 * load asks in is `first-content-browser.test.ts`; the two are separate files
 * so CI's shards can run them side by side.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
import { type HeldContentRun, heldContentLines } from './first-content-reading.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

const DRIVER = join(import.meta.dirname, 'first-content-browser-driver.ts');
const SUITE_MS = 250_000;
const SPAWN_MS = 240_000;

let run: HeldContentRun | null = null;
const result = (): HeldContentRun => {
  if (!run) throw new Error('the driver printed nothing');
  return run;
};

describe.skipIf(CHROME === null)('first content with a part of the path taken away', () => {
  beforeAll(() => {
    const r = spawnSync('bun', [DRIVER, 'held'], { encoding: 'utf8', timeout: SPAWN_MS });
    expect(r.status, r.stderr).toBe(0);
    run = JSON.parse(r.stdout.trim().split('\n').pop() ?? '') as HeldContentRun;
    console.log(`first content, held\n${heldContentLines(run)}`);
  }, SUITE_MS);

  it('a board shows its tasks though its socket never opens', () => {
    expect(result().boardWithoutSocket.contentMs).not.toBeNull();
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
