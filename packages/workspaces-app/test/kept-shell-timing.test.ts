/**
 * Prints how long a page opened before takes to show its words on a phone's
 * link, when the server's first reply is 1.5 s late. The numbers go in the
 * log and nothing here judges them: a loaded runner is slower than an idle
 * one. The one case says every load was measured.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
import type { KeptShellTiming } from './kept-shell-timing-reading.ts';

const CHROME = chromeForSuite();
const DRIVER = join(import.meta.dirname, 'kept-shell-timing-driver.ts');

describe.skipIf(CHROME === null)('a kept page on a slow phone link', () => {
  it('measures every load of every arm', () => {
    const r = spawnSync('bun', [DRIVER], { encoding: 'utf8', timeout: 190_000 });
    expect(r.status, r.stderr).toBe(0);
    const run = JSON.parse(r.stdout.trim().split('\n').pop() ?? '') as KeptShellTiming;
    for (const { what, ms } of run.arms) {
      const sorted = [...ms].sort((a, b) => a - b);
      console.log(
        `[kept-shell-timing] ${what}: median ${sorted[Math.floor(ms.length / 2)]} ms, ` +
          `n=${ms.length}, all ${ms.join(' ')}`,
      );
    }
    expect(run.arms.map((a) => a.ms.length)).toEqual([5, 5, 5]);
  }, 200_000);
});
