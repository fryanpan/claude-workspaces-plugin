/**
 * An attached app can show its own pages inside its own page, in both frames
 * the board hands out, and cannot show another app's.
 *
 * `app-nested-driver.ts` opens the app from a real board server in headless
 * Chromium, and its header says what each frame is. What the server answers,
 * and to whom, is `packages/server/test/app-nested-frames.test.ts`.
 *
 * audit: no-text — the driver reads a running page and server; nothing here
 * reads a source file, a bundle or a stylesheet.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
// Types only: importing a value would run the driver in this process.
import type { NestedReading } from './app-nested-driver.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

const DRIVER = join(import.meta.dirname, 'app-nested-driver.ts');
const SUITE_MS = 120_000;
const SPAWN_MS = 110_000;

const FRAMED: [string, string][] = [
  ['in its HTML', 'static'],
  ['made by its script', 'story'],
  ['inside a framed page', 'deep'],
  ['after its script changes the address', 'two'],
  ['through a redirect of the app', 'moved'],
  ['after a link inside the frame', 'landed'],
];

describe.skipIf(CHROME === null).each(['opaque', 'frame-host'] as const)(
  'an app framing its own pages, in the %s frame',
  (frame) => {
    let reading: NestedReading;

    beforeAll(() => {
      const r = spawnSync('bun', [DRIVER, frame], { encoding: 'utf8', timeout: SPAWN_MS });
      expect(r.status, r.stderr).toBe(0);
      reading = JSON.parse(r.stdout.trim().split('\n').at(-1) ?? '') as NestedReading;
    }, SUITE_MS);

    it.each(FRAMED)('shows a page %s, with its script and stylesheet', (_what, name) => {
      const f = reading.figures[name];
      expect(f, 'the page never reported').toBeDefined();
      expect(f?.script).toBe(true);
      expect(f?.color).toBe('rgb(4, 5, 6)');
      expect(f?.width).toBeGreaterThan(0);
      expect(f?.origin.includes('frames.localhost')).toBe(frame === 'frame-host');
    });

    it('gives a framed page no comment widget and no voice token', () => {
      expect(reading.figures.story).toMatchObject({ widget: false, voice: false });
    });

    it.runIf(frame === 'frame-host')('shows a framed page again after it reloads itself', () => {
      expect(reading.loads).toBe(2);
    });

    it("shows no other app's page, on this board or another, with or without its token", () => {
      expect(reading.foreignDone).toHaveLength(4);
      expect(reading.foreignRan).toEqual([]);
    });

    it("CONTROL: each other app's page runs when it is opened by itself", () => {
      expect(reading.foreignRanAlone.sort()).toEqual(['riverbend', 'saltmarsh']);
    });

    it('keeps its token off every address the app can see', () => {
      const seen = [
        ...Object.values(reading.figures).map((f) => f.href),
        reading.srcReadBack,
        ...reading.upstream,
      ];
      expect(reading.figures.story?.href.endsWith('/fig/?story')).toBe(true);
      expect(seen.filter((a) => /cw-(nest|frame)/.test(a))).toEqual([]);
    });
  },
);
