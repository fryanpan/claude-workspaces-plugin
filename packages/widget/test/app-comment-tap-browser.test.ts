/**
 * A tap on a comment on an attached app's page never reloads the app's frame,
 * at 1180x820 and 430 wide: the frame's document, the host page, the map view
 * in the frame's address and a layer the reader turned on all survive the
 * tap, and the tapped thread is open.
 *
 * Before, a thread an agent made by naming the page without its trailing
 * slash, or at `index.html`, read as another page, and a tap on its card
 * loaded that address in the frame.
 *
 * `app-comment-tap-driver.ts` drives the page; this file asserts on what it
 * measured.
 *
 * audit: no-text — the driver measures a running browser and server.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
import type { AfterTap, Reading, WidthReading } from './app-comment-tap-driver.ts';

/** The view the reader's pan writes into the frame's address. */
const PANNED = '?cw-frame=1&view=-122.4000%2C37.7548%2C12.00';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

const DRIVER = join(import.meta.dirname, 'app-comment-tap-driver.ts');
const SUITE_MS = 240_000;
const SPAWN_MS = 230_000;
const CASE_MS = 60_000;

let r: Reading | null = null;
const run = (width: string): WidthReading => {
  const got = r?.runs[width];
  if (!got) throw new Error(`the driver printed no run at ${width}`);
  return got;
};
const kept = (active: string): AfterTap => ({
  frameKept: true,
  hostKept: true,
  search: PANNED,
  layerOn: true,
  active,
});

describe.skipIf(CHROME === null)('a tap on a comment on an attached app page', () => {
  beforeAll(() => {
    const out = spawnSync('bun', [DRIVER], {
      encoding: 'utf8',
      timeout: SPAWN_MS,
      env: process.env,
    });
    expect(out.status, out.stderr).toBe(0);
    r = JSON.parse(out.stdout.trim().split('\n').pop() ?? '') as Reading;
  }, SUITE_MS);

  for (const width of ['1180', '430']) {
    it(
      `opens the thread a link names, at ${width} wide`,
      () => {
        expect(run(width).linkOpened).toBe(true);
      },
      CASE_MS,
    );

    it(
      `opens a thread made without the trailing slash in place, at ${width} wide`,
      () => {
        const got = run(width);
        expect(got.panned).toBe(PANNED);
        expect(got.slashless).toEqual(kept(got.ids.slashless));
      },
      CASE_MS,
    );

    it(
      `opens a thread made at index.html in place, at ${width} wide`,
      () => {
        const got = run(width);
        expect(got.index).toEqual(kept(got.ids.index));
      },
      CASE_MS,
    );

    it(
      `opens the linked thread at its pin with the frame kept, at ${width} wide`,
      () => {
        const got = run(width);
        expect(got.pin).toEqual(kept(got.ids.linked));
      },
      CASE_MS,
    );
  }
});
