/**
 * The lead chat's right panel on the board with a task open, a doc, a mock
 * and an attached app, at 1180x820 and 430x932: it starts below the page's
 * top bar, narrows the page rather than covering it, keeps its close control
 * on screen however the chat, the page and the task are scrolled, and gives
 * all its width back when closed. `right-panel-browser-driver.ts` does it in
 * headless Chromium against a real server; these cases assert on its JSON.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
import type { RightPanelRun } from './right-panel-browser-reading.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

const DRIVER = join(import.meta.dirname, 'right-panel-browser-driver.ts');
/** Two bundle builds, two launches, eight page loads. */
const SUITE_MS = 230_000;
const SPAWN_MS = 220_000;

let run: RightPanelRun | null = null;
const result = (): RightPanelRun => {
  if (!run) throw new Error('the driver printed nothing');
  return run;
};

/**
 * Why the driver failed, in the message's first line, which is all a CI log
 * shows: its error and the step it was on, then its whole log. The first line
 * of the log alone named the bundle build, the first step, whatever failed.
 */
function driverFailure(stderr: string, signal: string | null): string {
  const lines = stderr.trim().split('\n');
  const err =
    lines.filter((l) => /^error:|never happened|gave up/.test(l)).at(-1) ??
    (signal ? `killed by ${signal} at the suite's time budget` : 'the driver failed');
  const steps = lines.filter(
    (l) => l.startsWith('[right-panel-driver] ') && !l.includes('[chrome]'),
  );
  return `${err.trim()} (at: ${steps.at(-1)?.slice(21) ?? 'no step'})\n${stderr}`;
}

const right = (r: { left: number; width: number }): number => r.left + r.width;
const bottom = (r: { top: number; height: number }): number => r.top + r.height;

describe.skipIf(CHROME === null)('the right panel in a browser', () => {
  beforeAll(() => {
    const r = spawnSync('bun', [DRIVER], { encoding: 'utf8', timeout: SPAWN_MS });
    expect(r.status, driverFailure(r.stderr, r.signal)).toBe(0);
    run = JSON.parse(r.stdout.trim().split('\n').pop() ?? '') as RightPanelRun;
  }, SUITE_MS);

  it('runs on the board with a task open, a doc, a mock and an app, at both sizes', () => {
    expect(result().surfaces.map((s) => `${s.surface}@${s.width}`)).toEqual([
      'board@1180',
      'doc@1180',
      'mock@1180',
      'app@1180',
      'board@430',
      'doc@430',
      'mock@430',
      'app@430',
    ]);
  });

  it("starts below the page's top bar, whose rightmost control stays on top and clear of it", () => {
    for (const s of result().surfaces) {
      const at = `${s.surface}@${s.width}`;
      const { pane, barBottom, above } = s.open;
      expect(pane && barBottom && above, at).toBeTruthy();
      if (!pane || !barBottom || !above) continue;
      expect(pane.top, at).toBeGreaterThanOrEqual(barBottom - 1);
      expect(above.onTop, `${at} ${above.name}`).toBe(true);
      expect(bottom(above.rect), `${at} ${above.name}`).toBeLessThanOrEqual(pane.top + 1);
    }
  });

  it('wide, narrows the page so its rightmost control is left of the panel and takes taps', () => {
    for (const s of result().surfaces.filter((x) => x.width === 1180)) {
      const at = s.surface;
      const { pane, body, beside, docked, viewport } = s.open;
      expect(pane && body, at).toBeTruthy();
      if (!pane || !body) continue;
      expect(docked, at).toBe(true);
      expect(right(pane), at).toBe(viewport.width);
      expect(right(body), at).toBeLessThanOrEqual(pane.left + 1);
      if (beside) {
        expect(beside.onTop, `${at} ${beside.name}`).toBe(true);
        expect(right(beside.rect), `${at} ${beside.name}`).toBeLessThanOrEqual(pane.left + 1);
      }
    }
    // The board's open task and a mock's frame are controls beside it.
    const wide = result().surfaces.filter((x) => x.width === 1180);
    expect(wide.filter((x) => x.open.beside).map((x) => x.surface)).toEqual([
      'board',
      'mock',
      'app',
    ]);
  });

  it('narrow, is a sheet across the screen', () => {
    for (const s of result().surfaces.filter((x) => x.width === 430)) {
      expect(s.open.pane?.width, s.surface).toBe(s.open.viewport.width);
      expect(s.open.docked, s.surface).toBe(false);
    }
  });

  it('keeps the close control on screen and on top after the chat, the page and an open task scroll, and one tap closes', () => {
    for (const s of result().surfaces) {
      const at = `${s.surface}@${s.width}`;
      const { close, closeOnTop, listScroll, viewport } = s.scrolled;
      expect(listScroll.top, at).toBeGreaterThan(0);
      expect(close, at).not.toBeNull();
      if (!close) continue;
      expect(close.top, at).toBeGreaterThanOrEqual(0);
      expect(bottom(close), at).toBeLessThanOrEqual(viewport.height);
      expect(right(close), at).toBeLessThanOrEqual(viewport.width);
      expect(closeOnTop, at).toBe(true);
      expect(s.closed.pane, at).toBeNull();
    }
    // The open task and the doc really did scroll under it.
    for (const s of result().surfaces.filter((x) => x.surface === 'board' || x.surface === 'doc')) {
      expect(s.pageScrollers, `${s.surface}@${s.width}`).toBeGreaterThan(0);
    }
  });

  it("on a doc, is a tab beside the doc's comments, with one tap back to them, both stacked on asking, and one Close for both", () => {
    const runs = result().docTabs;
    expect(runs.map((d) => d.width)).toEqual([1180, 430]);
    for (const { width, steps } of runs) {
      const at = (step: string) => `${step}@${width}`;
      expect(steps.comments.tabs, at('tabs')).toEqual(['comments', 'chat']);
      expect(steps.comments, at('comments')).toMatchObject({
        selected: ['comments'],
        comments: true,
        chat: false,
      });
      expect(steps.agent, at('agent')).toMatchObject({
        selected: ['chat'],
        comments: false,
        chat: true,
      });
      expect(steps.back, at('back')).toMatchObject({
        selected: ['comments'],
        comments: true,
        chat: false,
      });
      expect(steps.both, at('both')).toMatchObject({ selected: [], comments: true, chat: true });
      expect(steps.closed, at('closed')).toMatchObject({
        open: false,
        docked: false,
        drawerPref: 'closed',
      });
      expect(steps.comments.docked, at('docked')).toBe(width === 1180);
    }
  });

  it("on a mock and an app, has a Comments tab that lists the frame's threads in the panel, and the agent button switches back", () => {
    const runs = result().frameTabs;
    expect(runs.map((r) => `${r.surface}@${r.width}`)).toEqual([
      'mock@1180',
      'app@1180',
      'mock@430',
      'app@430',
    ]);
    for (const { surface, width, steps } of runs) {
      const at = (step: string) => `${surface}:${step}@${width}`;
      expect(steps.chat.tabs, at('tabs')).toEqual(['comments', 'chat']);
      expect(steps.chat, at('chat')).toMatchObject({ chat: true, frameView: false });
      expect(steps.comments, at('comments')).toMatchObject({
        open: true,
        selected: ['comments'],
        comments: true,
        chat: false,
        frameView: true,
      });
      expect(steps.back, at('back')).toMatchObject({ chat: true, frameView: false });
    }
  });

  it('closed, takes no width: the page is as wide as before it opened', () => {
    for (const s of result().surfaces) {
      const at = `${s.surface}@${s.width}`;
      expect(s.closed.docked, at).toBe(false);
      expect(s.closed.body && right(s.closed.body), at).toBe(s.before.body && right(s.before.body));
    }
  });
});
