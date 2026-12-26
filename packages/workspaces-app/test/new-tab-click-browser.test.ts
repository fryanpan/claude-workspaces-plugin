/**
 * Bryan, by voice: "when I command click on the library and other parts of
 * the workspace, it should go to a different tab and follow my browser's
 * conventions." `new-tab-click-browser-driver.ts` clicks each surface in a
 * real browser at 1180x820 and 430x932; these cases read its JSON.
 */
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
// Types only: importing a value would run the driver in this process.
import type { NewTabRun } from './new-tab-click-browser-driver.ts';
import { sideBySide } from './side-by-side-drivers.ts';

const CHROME = chromeForSuite();
const DRIVER = join(import.meta.dirname, 'new-tab-click-browser-driver.ts');

let run: NewTabRun | null = null;
const result = (): NewTabRun => {
  if (!run) throw new Error('the driver printed nothing');
  return run;
};

describe.skipIf(CHROME === null)('in-app places follow the browser link conventions', () => {
  beforeAll(async () => {
    const runs = await sideBySide<NewTabRun>(DRIVER, [['1180'], ['430']], 230_000);
    run = {
      surfaces: runs[0]?.surfaces ?? [],
      steps: runs.flatMap((r) => r.steps),
      rows: runs.flatMap((r) => r.rows),
    };
  }, 240_000);

  it('opens the place in one new tab or window and leaves this page where it was', () => {
    const { steps } = result();
    const elsewhere = steps.filter((s) => s.kind !== 'plain');
    expect(elsewhere.length).toBeGreaterThan(0);
    for (const s of elsewhere) {
      const name = `${s.width} ${s.surface} ${s.kind}`;
      expect(s.opened, `${name} was not on screen`).not.toBeNull();
      expect(s.opened, [name, ...(s.lost ?? [])].join('\n')).toEqual([s.expected]);
      expect(s.after, name).toBe(s.before);
      // Shift opens a window of its own; Cmd/Ctrl and middle a tab in this one.
      expect(s.ownWindow, name).toEqual([s.kind === 'new-window']);
    }
  }, 60_000);

  it('keeps every row where it was when the review banner’s answer arrives', () => {
    // A row that moved under the pointer handed the click to "Have a meeting".
    const { rows } = result();
    expect(rows.map((r) => r.width).sort()).toEqual([1180, 430].sort());
    for (const r of rows) expect(r.after, String(r.width)).toBe(r.before);
  }, 60_000);

  it('a project file opened in a new tab arrives at its own doc page', () => {
    const { steps } = result();
    const file = steps.filter((s) => s.surface === 'library project file');
    expect(file.length).toBeGreaterThan(0);
    for (const s of file) {
      expect(s.expected, `${s.width} ${s.kind}`).toMatch(/\/library\?open=notes%2Fsurvey-\d\.md$/);
      expect(s.landed, `${s.width} ${s.kind}`).toMatch(/\/docs\/[^/?]+/);
    }
  }, 60_000);

  it('still moves this page in place on a plain click, and opens nothing', () => {
    const { steps } = result();
    const plain = steps.filter((s) => s.kind === 'plain');
    expect(plain.length).toBeGreaterThan(0);
    for (const s of plain) {
      const name = `${s.width} ${s.surface}`;
      expect(s.opened, `${name} was not on screen`).toEqual([]);
      expect(s.after, name).toBe(s.expected);
    }
  }, 60_000);

  it('reaches every surface at both widths', () => {
    const { surfaces, steps } = result();
    for (const width of [1180, 430]) {
      const seen = new Set(steps.filter((s) => s.width === width).map((s) => s.surface));
      expect([...seen].sort(), String(width)).toEqual([...surfaces].sort());
    }
  }, 60_000);
});
