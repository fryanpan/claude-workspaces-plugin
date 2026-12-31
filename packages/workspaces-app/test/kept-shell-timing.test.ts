/**
 * Prints how long a page opened before takes to show its words on a phone's
 * link, when the server's first reply is 1.5 s late. The numbers go in the
 * log and nothing here judges them: a loaded runner is slower than an idle
 * one. The one case says every load was measured.
 *
 * It runs only when asked, with `CW_KEPT_PAGE_TIMING=1` beside
 * `CW_BROWSER_TESTS=1`: thirty loads on a slow link take over a minute, and
 * no push needs the numbers. `kept-shell-browser.test.ts` holds the behaviour
 * on every push.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
import type { KeptShellTiming } from './kept-shell-timing-reading.ts';

const ASKED = process.env.CW_KEPT_PAGE_TIMING === '1';
const CHROME = ASKED ? chromeForSuite() : null;
const DRIVER = join(import.meta.dirname, 'kept-shell-timing-driver.ts');

describe.skipIf(CHROME === null)('a kept page on a slow phone link', () => {
  it('measures every load of every arm', () => {
    const r = spawnSync('bun', [DRIVER], { encoding: 'utf8', timeout: 190_000 });
    expect(r.status, r.stderr).toBe(0);
    const run = JSON.parse(r.stdout.trim().split('\n').pop() ?? '') as KeptShellTiming;
    const median = (ms: number[]) => [...ms].sort((a, b) => a - b)[Math.floor(ms.length / 2)];
    for (const { what, ms, sessionMs } of run.arms) {
      console.log(
        `[kept-shell-timing] ${what}: median ${median(ms)} ms, n=${ms.length}, ` +
          `all ${ms.join(' ')}; session answered ${sessionMs.join(' ')}`,
      );
    }
    expect(run.arms.map((a) => a.ms.length)).toEqual([5, 5, 5, 5, 5, 5]);
  }, 200_000);
});
