/**
 * A doc link tapped on a phone lands on the doc it names and stays there.
 * At 430x932 with touch on, signed in, with a landed follow of a lead who
 * sits on the board. `heading-link-tap-browser-driver.ts` drives a real
 * server and the real bundles; these cases assert on its JSON.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
// Types only: importing a value would run the driver in this process.
import type { HeadingTapRun } from './heading-link-tap-browser-driver.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

const DRIVER = join(import.meta.dirname, 'heading-link-tap-browser-driver.ts');
/** One bundle build, one launch, one tap and a three-second watch. */
const SUITE_MS = 160_000;
const SPAWN_MS = 150_000;

let run: HeadingTapRun | null = null;
const result = (): HeadingTapRun => {
  if (!run) throw new Error('the driver printed nothing');
  return run;
};

describe.skipIf(CHROME === null)('a doc link tapped in a heading on a phone', () => {
  beforeAll(() => {
    const r = spawnSync('bun', [DRIVER], { encoding: 'utf8', timeout: SPAWN_MS });
    expect(r.status, r.stderr).toBe(0);
    run = JSON.parse(r.stdout.trim().split('\n').pop() ?? '') as HeadingTapRun;
  }, SUITE_MS);

  it('ends on the linked doc, with its words on screen', () => {
    expect(result().address).toBe(result().target);
    expect(result().docShown).toBe(true);
  }, 60_000);

  it('loads the linked doc once and never the board', () => {
    expect(result().loads).toEqual([result().target]);
  }, 60_000);

  it("leaves the set's file list shut over the doc", () => {
    expect(result().listShut).toBe(true);
  }, 60_000);
});
