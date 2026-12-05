/**
 * A tap on a thread in the comment view of a mock that keeps its map view in
 * its query never reloads the mock's frame, at 1180x820 and 430 wide: the
 * frame's document, its address and a layer the reader turned on all survive
 * the tap. A thread made at this address and one made at another view whose
 * element this view draws are both opened at their ringed pin; one whose
 * element this view does not draw says the address it was made at.
 *
 * Before, a tap on a thread made at any other address loaded that address in
 * the frame, and a map that writes its view into the address on every pan
 * made that every thread.
 *
 * `mock-state-click-driver.ts` drives the page; this file asserts on what it
 * measured.
 *
 * audit: no-text — the driver measures a running browser and server.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
import type { Reading, WidthReading } from './mock-state-click-driver.ts';

/** The view the frame opens on, and the one a pan writes, as the driver sets them. */
const OPEN_VIEW = '-122.4287%2C37.7548%2C12.00';
const PANNED_VIEW = '-122.4000%2C37.7548%2C12.00';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

const DRIVER = join(import.meta.dirname, 'mock-state-click-driver.ts');
const SUITE_MS = 240_000;
const SPAWN_MS = 230_000;
const CASE_MS = 60_000;

let r: Reading | null = null;
const run = (width: string): WidthReading => {
  const got = r?.runs[width];
  if (!got) throw new Error(`the driver printed no run at ${width}`);
  return got;
};

describe.skipIf(CHROME === null)(
  'a tap on a thread in a mock that keeps state in its query',
  () => {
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
        `opens a thread made at this address at its pin, the frame kept, at ${width} wide`,
        () => {
          const { opened, same } = run(width);
          expect(opened).toBe(`?inj=1&view=${OPEN_VIEW}&cw-frame=1`);
          expect(same).toEqual({
            sameDocument: true,
            search: opened,
            layerOn: true,
            active: run(width).ids.same,
            ringed: true,
            madeAt: null,
          });
        },
        CASE_MS,
      );

      it(
        `opens a thread made at another view where it is, with no load, at ${width} wide`,
        () => {
          const { panned, moved } = run(width);
          expect(panned).toBe(`?inj=1&view=${PANNED_VIEW}&cw-frame=1`);
          expect(moved).toEqual({
            sameDocument: true,
            search: panned,
            layerOn: true,
            active: run(width).ids.moved,
            ringed: true,
            madeAt: null,
          });
        },
        CASE_MS,
      );

      it(
        `says where a thread was made when this view does not draw it, at ${width} wide`,
        () => {
          const { panned, gone } = run(width);
          expect(gone).toEqual({
            sameDocument: true,
            search: panned,
            layerOn: true,
            active: run(width).ids.gone,
            ringed: false,
            madeAt: 'Made at ?inj=1&view=-122.4100,37.7600,13.00',
          });
        },
        CASE_MS,
      );
    }
  },
);
