/**
 * The board's bottom bar at 430px: Messages is always there, and the tabs
 * share the bar's full width evenly (Bryan, 8 Dec: "enable the messages
 * button at the bottom on navbar always and fix the spacing so buttons take
 * up full width").
 *
 * The bar used to end 72px short of the right edge: it reserved the feedback
 * widget bubble's column as right padding so the bubble would not sit on a
 * tab. Now the widget's controls stand above the bar (board.css sets the
 * widget's own `--cw-dock-h` hook to the bar's height), so the tabs reach the
 * edge and every tab still hit-tests to itself.
 *
 * WHY A REAL BROWSER. Widths, the widget's `calc()` of `max()` and `env()`,
 * and hit-testing are layout; happy-dom has none (`css-harness.ts`). The page
 * is the real nav markup from `buildShell`, the real board, base and token
 * sheets in the order the board links them, and a stand-in widget element
 * whose shadow root holds the widget's REAL stylesheet and its `.fab`. The
 * stand-in writes the inline `--cw-dock-h: 0px` the real widget writes when
 * it has no dock of its own, which is the value board.css has to outrank.
 *
 * CONTROL: the pre-fix right padding is put back in the same page and the
 * same reading has to find the tabs ending short, so a pass below is the
 * change and not a probe that cannot see the gap.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
import { RUN_ID_ENV, profilesOfRun } from '../../../scripts/ui-shot-lib.ts';
import { widgetStyles } from '../../widget/src/styles.ts';
import { MIC_CSS } from '../../widget/src/widget-mic.ts';
import { buildShell } from '../src/board/board-shell.ts';
import { OPEN_PROPS_FILES } from '../src/tokens-manifest.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

const SRC = join(import.meta.dirname, '../src');
const SHOT = join(import.meta.dirname, '../../../scripts/ui-shot.ts');

// audit: not-source — the sheets are INSTALLED into a real browser and every
// expectation below is a measured pixel; nothing asserts on their text.
const readText = (path: string): string => readFileSync(path, 'utf8');

/** `/app/tokens.css` as served: the vendored Open Props files, then the
 *  mapping (see lead-banner-row-browser.test.ts for why both). */
function servedTokens(): string {
  const fromPkg = createRequire(join(import.meta.dirname, '../package.json'));
  return [
    ...OPEN_PROPS_FILES.map((f) => readText(fromPkg.resolve(`open-props/${f}`))),
    readText(join(SRC, 'tokens.css')),
  ].join('\n');
}

const BROWSER_CASE_MS = 120_000;
const SPAWN_MS = 110_000;

const dirs: string[] = [];
const owned: string[] = [];

/** The board shell's own nav, with a 44px stand-in for the agent button the
 *  lead chat draws into the dock's slot. */
function navMarkup(): string {
  const root = document.createElement('div');
  document.body.append(root);
  buildShell(document, root, 'Harborlight', 'w-harbor');
  const nav = root.querySelector('#board-nav');
  root.remove();
  if (!nav) throw new Error('buildShell drew no #board-nav');
  const slot = nav.querySelector<HTMLElement>('#board-lead-chat');
  if (slot) {
    slot.hidden = false;
    slot.innerHTML = '<span style="display:inline-block;width:44px;height:44px"></span>';
  }
  return nav.outerHTML;
}

function buildPage(): string {
  const rows = Array.from(
    { length: 40 },
    (_, i) => `<p>Riverbend slipway survey, item ${i + 1}</p>`,
  ).join('');
  const html = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<style>${readText(join(SRC, 'board.css'))}</style>
<style>${readText(join(SRC, 'styles.css'))}</style>
<style>${servedTokens()}</style>
</head><body class="board-body">
<div id="board-root"><div class="board-main" id="board-main">${navMarkup()}
<section class="board-col">${rows}</section></div></div>
<claude-feedback-widget></claude-feedback-widget>
<script>
customElements.define('claude-feedback-widget', class extends HTMLElement {
  connectedCallback() {
    const root = this.attachShadow({ mode: 'open' });
    root.innerHTML = '<style>' + ${JSON.stringify(widgetStyles + MIC_CSS)} + '</style><button class="fab-list side">L</button><button class="fab-list fab-mic">V</button><button class="fab">+</button>';
    this.style.setProperty('--cw-dock-h', '0px');
  }
});
</script>
</body></html>`;
  const dir = mkdtempSync(join(tmpdir(), 'cw-nav-full-width-'));
  dirs.push(dir);
  const file = join(dir, 'board.html');
  writeFileSync(file, html);
  return file;
}

interface Bar {
  position: string;
  left: number;
  right: number;
  top: number;
  /** Visible tabs, left to right. */
  tabs: Array<{ label: string; left: number; right: number; width: number; reached: boolean }>;
  /** The agent button's dock, or null when it is not drawn. */
  dock: { left: number; right: number } | null;
}

interface Reading {
  innerHeight: number;
  owner: Bar;
  noChat: Bar;
  /** The pre-fix arrangement, rebuilt: the bar's old right padding. */
  control: Bar;
  fab: { top: number; bottom: number; right: number };
  /** The bubble's bottom while the widget's own 90px review dock is up. */
  fabWithDock: number;
  /** The topmost widget button's top minus the last row's bottom, scrolled to the end. */
  daylight: number;
}

const PROBE = `(() => {
  const nav = document.getElementById('board-nav');
  const slot = document.getElementById('board-lead-chat');
  const r = (el) => el.getBoundingClientRect();
  const read = () => {
    const b = r(nav);
    const tabs = [...nav.querySelectorAll('.board-nav-item')]
      .filter((t) => t.offsetParent !== null || getComputedStyle(t).display !== 'none')
      .filter((t) => r(t).width > 0)
      .map((t) => {
        const box = r(t);
        const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
        return {
          label: t.querySelector('.board-nav-label').textContent.trim(),
          left: +box.left.toFixed(1),
          right: +box.right.toFixed(1),
          width: +box.width.toFixed(1),
          reached: !!hit && hit.closest('.board-nav-item') === t,
        };
      })
      .sort((a, c) => a.left - c.left);
    const dockEl = nav.querySelector('.board-nav-dock');
    const d = r(dockEl);
    return {
      position: getComputedStyle(nav).position,
      left: +b.left.toFixed(1),
      right: +b.right.toFixed(1),
      top: +b.top.toFixed(1),
      tabs,
      dock: d.width > 0 ? { left: +d.left.toFixed(1), right: +d.right.toFixed(1) } : null,
    };
  };
  const owner = read();
  slot.hidden = true;
  const noChat = read();
  nav.style.paddingRight = 'calc(max(18px, env(safe-area-inset-right)) + 54px)';
  const control = read();
  nav.style.paddingRight = '';
  // The page's tail at the scroll end against the topmost widget button.
  window.scrollTo(0, document.documentElement.scrollHeight);
  const rows = document.querySelectorAll('.board-col p');
  let stackTop = Infinity;
  for (const el of document.querySelector('claude-feedback-widget').shadowRoot.querySelectorAll('button')) {
    stackTop = Math.min(stackTop, el.getBoundingClientRect().top);
  }
  const daylight = +(stackTop - rows[rows.length - 1].getBoundingClientRect().bottom).toFixed(1);
  const host = document.querySelector('claude-feedback-widget');
  const fabEl = host.shadowRoot.querySelector('.fab');
  const f = r(fabEl);
  // The widget showing its own review-item dock writes the dock's measured
  // height; that value has to stand, or the bubble lands on the dock.
  host.style.setProperty('--cw-dock-h', '90px');
  const withDock = r(fabEl);
  host.style.setProperty('--cw-dock-h', '0px');
  return JSON.stringify({
    innerHeight: innerHeight,
    owner, noChat, control,
    fab: { top: +f.top.toFixed(1), bottom: +f.bottom.toFixed(1), right: +f.right.toFixed(1) },
    fabWithDock: +withDock.bottom.toFixed(1),
    daylight,
  });
})()`;

function measure(size: string): Reading {
  const html = buildPage();
  const dir = mkdtempSync(join(tmpdir(), 'cw-nav-full-width-probe-'));
  dirs.push(dir);
  const file = join(dir, 'probe.js');
  writeFileSync(file, PROBE);
  const runId = `navfullwidth${process.pid}${owned.length}`;
  owned.push(runId);
  const run = spawnSync(
    'bun',
    [SHOT, '--url', `file://${html}`, '--size', size, '--settle', '200', '--eval-file', file],
    { encoding: 'utf8', timeout: SPAWN_MS, env: { ...process.env, [RUN_ID_ENV]: runId } },
  );
  expect(run.status, run.stderr).toBe(0);
  const out = (JSON.parse(run.stdout) as { result: string }).result;
  return JSON.parse(out) as Reading;
}

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  const tmp = tmpdir();
  for (const runId of owned) {
    for (const name of profilesOfRun(readdirSync(tmp), runId)) {
      rmSync(join(tmp, name), { recursive: true, force: true });
    }
  }
});

const LABELS = ['Home', 'Tasks', 'Library', 'Activity', 'Messages'];

function evenAndFull(bar: Bar): void {
  expect(bar.tabs.map((t) => t.label)).toEqual(LABELS);
  const widths = bar.tabs.map((t) => t.width);
  expect(Math.max(...widths) - Math.min(...widths)).toBeLessThanOrEqual(2);
  // Edge to edge: the first thing in the bar starts at its left edge, the
  // last tab ends at its right edge, and nothing is left between.
  const first = bar.dock ?? bar.tabs[0];
  expect(first?.left).toBeCloseTo(bar.left, 0);
  expect(bar.tabs.at(-1)?.right).toBeCloseTo(bar.right, 0);
  for (const t of bar.tabs) expect(t.reached, t.label).toBe(true);
}

describe.skipIf(!CHROME)('the board bottom bar at 430px, in a real browser', () => {
  it(
    'shows Messages, and its tabs share the full width evenly with the widget on the page',
    () => {
      const r = measure('430x932');
      // CONTROL: this really is the fixed bottom bar, spanning the screen.
      expect(r.owner.position).toBe('fixed');
      expect(r.owner.left).toBe(0);
      expect(r.owner.right).toBe(430);

      // The owner: the agent button at the left end, then five even tabs.
      expect(r.owner.dock).not.toBeNull();
      evenAndFull(r.owner);
      // A reader with no chat: no agent button, no empty dock, Messages kept.
      expect(r.noChat.dock).toBeNull();
      evenAndFull(r.noChat);

      // The widget's bubble stands above the bar, not on a tab.
      expect(r.fab.bottom).toBeLessThanOrEqual(r.owner.top);
      // The page's last row ends above the lifted button stack.
      expect(r.daylight).toBeGreaterThanOrEqual(8);
      // With the widget's own 90px dock up, its measured height wins.
      expect(r.fabWithDock).toBeCloseTo(r.innerHeight - 90 - 18, 0);

      // CONTROL: with the old reservation put back, the same reading finds
      // the tabs ending short of the edge — the gap this change closes.
      expect(r.control.tabs.at(-1)?.right ?? 0).toBeLessThan(r.control.right - 60);
    },
    BROWSER_CASE_MS,
  );

  it(
    'at 1180x820 the nav is still the left rail, and the bubble is not lifted',
    () => {
      const r = measure('1180x820');
      expect(r.owner.position).not.toBe('fixed');
      expect(r.owner.top).toBeLessThan(r.innerHeight / 2);
      expect(r.owner.tabs.map((t) => t.label)).toContain('Messages');
      // max(18px, safe-area) above the viewport's bottom, as before.
      expect(r.fab.bottom).toBeCloseTo(r.innerHeight - 18, 0);
    },
    BROWSER_CASE_MS,
  );
});
