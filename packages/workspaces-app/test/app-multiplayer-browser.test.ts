/**
 * Two people on one attached app, in a real browser at 1180x820: each keeps
 * a view of their own, shared state reaches both live (from a person and from
 * the board's agent), one follows the other from inside the app, and their
 * own move ends the follow.
 *
 * `app-multiplayer-browser-driver.ts` drives both pages; this file asserts on
 * what it measured.
 *
 * audit: no-text — the driver measures a running browser and server.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
// Types only: importing a value would run the driver in this process.
import type { MultiplayerRun } from './app-multiplayer-browser-driver.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

const DRIVER = join(import.meta.dirname, 'app-multiplayer-browser-driver.ts');
const SUITE_MS = 200_000;
const SPAWN_MS = 190_000;
const CASE_MS = 60_000;

let r: MultiplayerRun | null = null;
const got = (): MultiplayerRun => {
  if (!r) throw new Error('the driver printed no run');
  return r;
};

describe.skipIf(CHROME === null)('two people on one attached app', () => {
  beforeAll(() => {
    const out = spawnSync('bun', [DRIVER], {
      encoding: 'utf8',
      timeout: SPAWN_MS,
      env: process.env,
    });
    expect(out.status, out.stderr).toBe(0);
    r = JSON.parse(out.stdout.trim().split('\n').pop() ?? '') as MultiplayerRun;
  }, SUITE_MS);

  it(
    "each changes their own view while the other's stays put",
    () => {
      expect(got().ownViews).toEqual({ riverbend: 3, bob: 1 });
      expect(got().riverbendSpotZoom).toBe(3);
    },
    CASE_MS,
  );

  it(
    'shared state from a person and from the agent reaches both pages live',
    () => {
      expect(got().sharedByPerson).toEqual({
        riverbend: ['saltmarsh-ferries'],
        bob: ['saltmarsh-ferries'],
      });
      const both = ['saltmarsh-ferries', 'harborlight-tides'];
      expect(got().sharedByAgent).toEqual({ riverbend: both, bob: both });
    },
    CASE_MS,
  );

  it(
    "a follower sees the leader's view change within 1s",
    () => {
      expect(got().bobSawRiverbend).toBe(true);
      expect(got().followLanded).toBe(3);
      expect(got().followed).toBe(4);
      expect(got().followWithinBound).toBe(true);
    },
    CASE_MS,
  );

  it(
    "a follower's own move ends the follow",
    () => {
      expect(got().afterOwnMove).toEqual({ bob: 3, riverbendAt: 5, stillFollowing: false });
    },
    CASE_MS,
  );
});
