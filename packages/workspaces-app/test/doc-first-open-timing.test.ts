/**
 * Prints how long a doc takes to show its words on a phone's link the first
 * time it is opened, with and without the early read, and the next time. The
 * numbers go in the log and nothing here judges them: a loaded runner is
 * slower than an idle one. The one case says every load was measured.
 *
 * It runs only when asked, with `CW_DOC_OPEN_TIMING=1` beside
 * `CW_BROWSER_TESTS=1`. `doc-first-open-browser.test.ts` holds the behaviour
 * on every push.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
import type { DocFirstOpenTiming } from './doc-first-open-reading.ts';

const CHROME = process.env.CW_DOC_OPEN_TIMING === '1' ? chromeForSuite() : null;
const DRIVER = join(import.meta.dirname, 'doc-first-open-timing-driver.ts');

describe.skipIf(CHROME === null)('a doc on a slow phone link', () => {
  it('measures every load of every arm', () => {
    const r = spawnSync('bun', [DRIVER], { encoding: 'utf8', timeout: 190_000 });
    expect(r.status, r.stderr).toBe(0);
    const run = JSON.parse(r.stdout.trim().split('\n').pop() ?? '') as DocFirstOpenTiming;
    const median = (ms: number[]) => [...ms].sort((a, b) => a - b)[Math.floor(ms.length / 2)];
    for (const { what, ms, scriptMs } of run.arms) {
      console.log(
        `[doc-first-open-timing] ${what}: median ${median(ms)} ms, n=${ms.length}, ` +
          `all ${ms.join(' ')}; script started ${scriptMs.join(' ')}`,
      );
    }
    expect(run.arms.map((a) => a.ms.length)).toEqual([5, 5, 10]);
  }, 200_000);
});
