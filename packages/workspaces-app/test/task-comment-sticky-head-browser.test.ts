/**
 * A task's comment box, focused on a short panel, lands clear of the panel's
 * sticky head and tab row — measured in a real browser.
 *
 * THE FAULT. Measured on an Android phone at 133% zoom (289x546 CSS): with the
 * keyboard up the task panel was 210px tall and its sticky head plus tab row
 * took 156px of it. Tapping "Add a comment" left the box at 96-137, under the
 * tab row; what the reader typed went into a box they could not see. The
 * browser's reveal counts a box under a sticky row as already visible, so the
 * box carries a scroll-margin that clears the head and the tab row.
 *
 * THE PROBE. The board's real stylesheets on a page shaped like the panel, at
 * that size with that keyboard. The box is scrolled under the tab row, as the
 * phone left it, then focused, and its box is read against the tab row and
 * the panel's bottom. `before` is the control that it really started hidden.
 *
 * WHY A REAL BROWSER. Which box covers which is used geometry, and happy-dom
 * lays nothing out.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

const SRC = join(import.meta.dirname, '../src');
const SHOT = join(import.meta.dirname, '../../../scripts/ui-shot.ts');
const BROWSER_CASE_MS = 60_000;

// audit: not-source — the sheets are INSTALLED into a real browser; every
// expectation in this file is a measured box.
const readText = (path: string): string => readFileSync(path, 'utf8');

/** The phone the fault was measured on, at 133%: the window, and what the
 *  keyboard covered of it (546 - 313). */
const SIZE = '289x546';
const KEYBOARD = 233;
const HEAD = 115;

interface Reading {
  before: { top: number; bottom: number };
  after: { top: number; bottom: number };
  tabsBottom: number;
  panelBottom: number;
  focused: boolean;
}

function page(): string {
  const comments = Array.from(
    { length: 12 },
    (_, i) => `<p>Bob checks the Riverbend tide table, row ${i + 1}.</p>`,
  ).join('');
  // board.css before styles.css: the order the board shell links them in.
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<style>${readText(join(SRC, 'board.css'))}</style>
<style>${readText(join(SRC, 'styles.css'))}</style>
<style>:root { --kb-bottom: ${KEYBOARD}px; }</style>
</head><body class="board-body board-detail-open">
<div class="board-detail"><div class="board-detail-panel" style="--board-detail-head-h: ${HEAD}px">
  <div class="board-detail-head" style="height: ${HEAD}px; box-sizing: border-box">Check the Riverbend slipway</div>
  <div class="board-detail-tabs"><button class="board-detail-tab" aria-selected="true">Comments</button><button class="board-detail-tab">Activity</button></div>
  <div class="board-detail-tabpanel"><section class="board-discussion">${comments}
    <form class="board-comment-form"><div class="md-composer md-composer-live"><div class="md-composer-surface">
      <div class="ProseMirror" contenteditable="true"><p>Harborlight</p></div>
    </div></div><button type="button">Comment</button></form>
  </section></div>
</div></div></body></html>`;
}

const PROBE = `(() => {
  const panel = document.querySelector('.board-detail-panel');
  const box = document.querySelector('.board-comment-form .ProseMirror');
  const tabs = document.querySelector('.board-detail-tabs');
  const rect = () => { const r = box.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom) }; };
  // Where the phone left it: the box's top under the tab row (as far under
  // as the panel scrolls).
  panel.scrollTop += box.getBoundingClientRect().top - (panel.getBoundingClientRect().top + 100);
  const before = rect();
  box.focus();
  // The reveal the browser runs when the keyboard comes up: the nearest
  // scroll that brings the focused box into view. focus() alone reveals
  // nothing here, because the box is already inside the scrollport.
  box.scrollIntoView({ block: 'nearest' });
  return JSON.stringify({
    before,
    after: rect(),
    tabsBottom: Math.round(tabs.getBoundingClientRect().bottom),
    panelBottom: Math.round(panel.getBoundingClientRect().bottom),
    focused: document.activeElement === box,
  });
})()`;

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe.skipIf(CHROME === null)('the task comment box on a short phone panel', () => {
  it(
    'lands clear of the sticky head and above the panel bottom when focused',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'cw-task-comment-head-'));
      dirs.push(dir);
      const html = join(dir, 'task.html');
      writeFileSync(html, page());
      const probe = join(dir, 'probe.js');
      writeFileSync(probe, PROBE);
      const r = spawnSync(
        'bun',
        [SHOT, '--url', `file://${html}`, '--size', SIZE, '--settle', '200', '--eval-file', probe],
        { encoding: 'utf8', timeout: BROWSER_CASE_MS - 5_000 },
      );
      expect(r.status, r.stderr).toBe(0);
      const m = JSON.parse((JSON.parse(r.stdout) as { result: string }).result) as Reading;

      // Control: the box started under the tab row, as the phone left it.
      expect(m.before.top, JSON.stringify(m)).toBeLessThan(m.tabsBottom);
      expect(m.focused, JSON.stringify(m)).toBe(true);
      expect(m.after.top, JSON.stringify(m)).toBeGreaterThanOrEqual(m.tabsBottom);
      expect(m.after.bottom).toBeLessThanOrEqual(m.panelBottom);
    },
    BROWSER_CASE_MS,
  );
});
