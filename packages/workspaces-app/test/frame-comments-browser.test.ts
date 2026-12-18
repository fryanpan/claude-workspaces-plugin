/**
 * A mock's and an attached app's comments in the host page's right panel, at
 * 1180x820 and 430x932: Comments in the bar lists the frame's threads in the
 * panel, not in the frame; a tap on a card rings its pin in the frame; a tap
 * on a pin in the frame opens its card in the panel; and a thread made
 * elsewhere arrives in the open panel. `frame-comments-browser-driver.ts`
 * does it in headless Chromium against a real server; these cases assert on
 * its JSON.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
import type { SurfaceRun } from './frame-comments-browser-driver.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

const DRIVER = join(import.meta.dirname, 'frame-comments-browser-driver.ts');
/** Two bundle builds, one launch, eight page loads. */
const SUITE_MS = 200_000;
const SPAWN_MS = 190_000;

let runs: SurfaceRun[] | null = null;
const result = (): SurfaceRun[] => {
  if (!runs) throw new Error('the driver printed nothing');
  return runs;
};
const each = (check: (r: SurfaceRun, at: (step: string) => string) => void) => {
  for (const r of result()) check(r, (step) => `${r.surface}:${step}@${r.width}`);
};

describe.skipIf(CHROME === null)("a mock's and an app's comments in the right panel", () => {
  beforeAll(() => {
    const r = spawnSync('bun', [DRIVER], { encoding: 'utf8', timeout: SPAWN_MS });
    const err = r.stderr.split('\n').filter((l) => /^error:|never happened|gave up/.test(l));
    expect(r.status, `${err.at(-1) ?? 'the driver failed'}\n${r.stderr}`).toBe(0);
    runs = JSON.parse(r.stdout.trim().split('\n').pop() ?? '') as SurfaceRun[];
  }, SUITE_MS);

  it('runs on a mock and an app, at both sizes', () => {
    expect(result().map((r) => `${r.surface}@${r.width}`)).toEqual([
      'mock@1180',
      'app@1180',
      'mock@430',
      'app@430',
    ]);
  });

  it("lists the frame's threads in the host panel when Comments is tapped, with the frame's own view shut", () => {
    each((r, at) => {
      expect(r.opened.shown, at('shown')).toBe(true);
      expect(r.opened.frameView, at('bar pressed')).toBe(true);
      expect(r.opened.listed, at('listed')).toEqual(
        expect.arrayContaining([r.ids.first, r.ids.second]),
      );
      expect(r.card.frame, at('frame view')).toMatchObject({ view: false });
    });
  });

  it("shuts a view the frame opened before the host's word, and gives the page its width back", () => {
    each((r, at) => {
      // The control: on a wide screen the view takes a strip beside the page.
      if (r.width === 1180) expect(r.late.before, at('strip before')).toBeGreaterThan(300);
      expect(r.late, at('after')).toMatchObject({ after: 0, view: false });
    });
  });

  it('focuses the pin in the frame when a thread is tapped in the panel', () => {
    each((r, at) => {
      expect(r.card.panel.active, at('card')).toBe(r.ids.first);
      expect(r.card.frame, at('pin')).toMatchObject({
        ringed: r.ids.first,
        activeThread: r.ids.first,
      });
    });
  });

  it('opens the thread in the panel when its pin is tapped in the frame', () => {
    each((r, at) => {
      expect(r.pin.frame.ringed, at('pin')).toBe(r.ids.second);
      expect(r.pin.panel, at('card')).toMatchObject({ shown: true, active: r.ids.second });
      expect(r.pin.frame, at('frame view')).toMatchObject({ view: false });
    });
  });

  it('shows a thread made elsewhere in the open panel', () => {
    each((r, at) => {
      expect(r.live.listed, at('live')).toContain(r.ids.live);
    });
  });
});
