/**
 * A board opened again shows its tasks from this device before its data
 * comes, then the current ones, and never to anybody else.
 * `board-device-copy-browser-driver.ts` does it in headless Chromium; these
 * cases assert on the JSON it prints. No case asserts a duration.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
import type { DeviceCopyRun } from './board-device-copy-browser-reading.ts';

const CHROME = chromeForSuite();
const DRIVER = join(import.meta.dirname, 'board-device-copy-browser-driver.ts');

let run: DeviceCopyRun | null = null;
const result = (): DeviceCopyRun => {
  if (!run) throw new Error('the driver printed nothing');
  return run;
};

describe.skipIf(CHROME === null)('a board this device kept a copy of', () => {
  beforeAll(() => {
    const r = spawnSync('bun', [DRIVER], { encoding: 'utf8', timeout: 190_000 });
    expect(r.status, r.stderr).toBe(0);
    run = JSON.parse(r.stdout.trim().split('\n').pop() ?? '') as DeviceCopyRun;
  }, 200_000);

  it('shows the old tasks while its data is held, then what changed while it was closed', () => {
    const { changed, report } = result();
    expect([...changed.saw].sort()).toEqual([
      'Order new rope',
      'Paint the ferry',
      'Survey the pilings',
    ]);
    expect([...changed.after].sort()).toEqual([
      'Hang the Riverbend sign',
      'Order new rope',
      'Survey the ferry steps',
    ]);
    expect(changed.reloads).toBe(0);
    expect(Number(report.msToContent)).toBeGreaterThanOrEqual(Number(report.msToDeviceCopy));
  });

  it("ends right with no reload when the server rebuilt the board's doc in between", () => {
    const { rebuilt, sharedClients } = result();
    // Control: the copy and the server's doc share no history.
    expect(sharedClients).toEqual([]);
    expect(rebuilt.saw).toContain('Order new rope');
    expect([...rebuilt.after].sort()).toEqual([
      'Hang the Riverbend sign',
      'Order new chain',
      'Survey the ferry steps',
    ]);
    expect(rebuilt.reloads).toBe(0);
  });

  it('shows another person none of it, and deletes it', () => {
    const { bob, keptForBob } = result();
    expect(keptForBob).toBeNull();
    expect(bob.saw).toEqual([]);
    expect(bob.after).toContain('Order new chain');
  });

  it('is gone after a sign-out', () => {
    const { beforeSignOut, keptAfterSignOut, signedOut } = result();
    expect(beforeSignOut?.who).toBe('user:u-alice');
    expect(keptAfterSignOut).toBeNull();
    expect(signedOut.saw).toEqual([]);
    expect(signedOut.after).toContain('Order new chain');
  });
});
