/**
 * A share visitor on an attached app, in a real browser at 1180x820 (the app
 * state design's decision 2): the visitor's host page is in the presence
 * room, so the owner sees them on the app; the visitor sees shared state live
 * and cannot write it; and the visitor can follow the owner's view.
 *
 * `app-share-visitor-browser-driver.ts` drives both pages; this file asserts
 * on what it measured.
 *
 * audit: no-text — the driver measures a running browser and server.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
// Types only: importing a value would run the driver in this process.
import type { ShareVisitorRun } from './app-share-visitor-browser-driver.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

const DRIVER = join(import.meta.dirname, 'app-share-visitor-browser-driver.ts');
const SUITE_MS = 200_000;
const SPAWN_MS = 190_000;
const CASE_MS = 60_000;

let r: ShareVisitorRun | null = null;
const got = (): ShareVisitorRun => {
  if (!r) throw new Error('the driver printed no run');
  return r;
};

describe.skipIf(CHROME === null)('a share visitor on an attached app', () => {
  beforeAll(() => {
    const out = spawnSync('bun', [DRIVER], {
      encoding: 'utf8',
      timeout: SPAWN_MS,
      env: process.env,
    });
    expect(out.status, out.stderr).toBe(0);
    r = JSON.parse(out.stdout.trim().split('\n').pop() ?? '') as ShareVisitorRun;
  }, SUITE_MS);

  it(
    "is in the presence room: the owner's app lists them with their view",
    () => {
      expect(got().ownerSeesVisitor).toEqual({ name: 'Riverbend' });
    },
    CASE_MS,
  );

  it(
    'sees shared state live and cannot write it',
    () => {
      expect(got().visitorLayers).toEqual(['saltmarsh-ferries']);
      expect(got().visitorCanWrite).toBe(false);
      expect(got().visitorWrite).toBe('This app is read-only for you.');
    },
    CASE_MS,
  );

  it(
    "follows the owner's view from inside the app",
    () => {
      expect(got().followed).toBe(3);
    },
    CASE_MS,
  );
});
