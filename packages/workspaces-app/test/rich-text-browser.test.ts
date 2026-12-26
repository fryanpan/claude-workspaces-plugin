/**
 * The doc's editor on a component's own words, on two real doc pages at once:
 * what both people type reaches the file in the author's spelling, the
 * formatting menu and the undo key work, the component still builds from what
 * was written, and the menu fits at 1180x820 and at 430 wide.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
import type { RichTextReading } from './rich-text-browser-driver.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

const SUITE_MS = 200_000;
const SPAWN_MS = 180_000;
const CASE_MS = 60_000;

const TYPED = `
The ferry runs hourly. Say a &lt; b.

- one
- two

Riverbend stops are _quieter now_.
`;

let r: RichTextReading;

describe.skipIf(CHROME === null)('the doc editor inside a component, on two pages', () => {
  beforeAll(() => {
    const run = spawnSync('bun', [join(import.meta.dirname, 'rich-text-browser-driver.ts')], {
      encoding: 'utf8',
      timeout: SPAWN_MS,
    });
    expect(run.status, run.stderr).toBe(0);
    r = JSON.parse(run.stdout.trim().split('\n').at(-1) ?? '') as RichTextReading;
  }, SUITE_MS);

  it(
    'writes what both people typed, and leaves the rest of the file as it was',
    () => {
      expect(r.typed).toBe(TYPED);
      expect(r.around).toBe(
        "# Harborlight ferry\n\nThe ferry log.\n\nimport Story from './parts/story.tsx'\n\n\n\nSaltmarsh notes below.\n",
      );
    },
    CASE_MS,
  );

  it(
    'bolds from the formatting menu, and the undo key takes only that back',
    () => {
      expect(r.bolded).toBe(TYPED.replace('hourly', '**hourly**'));
      expect(r.undone).toBe(TYPED);
    },
    CASE_MS,
  );

  it(
    'shows both people the same text',
    () => {
      const want = [
        'The ferry runs hourly. Say a < b.',
        '- one',
        '- two',
        'Riverbend stops are quieter now.',
      ];
      expect([r.alice, r.bob]).toEqual([want, want]);
    },
    CASE_MS,
  );

  it(
    'leaves a source the component still builds from, and nothing of the editor',
    () => {
      expect(r.error).toBe('');
      expect(r.built).toContain('Say a < b.');
      expect(r.left).toBe(0);
    },
    CASE_MS,
  );

  it(
    'draws the menu inside the window without moving the text',
    () => {
      const good = { inside: true, textMoved: 0, goneAfter: true };
      expect(r.bars).toEqual([
        { viewport: 1180, ...good },
        { viewport: 430, ...good },
      ]);
    },
    CASE_MS,
  );

  it(
    'lays the menu out in the element a component names, moving nothing as focus comes and goes',
    () => {
      const good = {
        position: 'static',
        textMoved: [0, 0],
        shown: [false, true, false],
        whole: true,
      };
      expect(r.inPlace).toEqual([
        { viewport: 1180, ...good, wraps: expect.any(Boolean) },
        { viewport: 430, ...good, wraps: true },
      ]);
    },
    CASE_MS,
  );

  it(
    'keeps the file-change notice off the menu and the line being typed',
    () => {
      const good = {
        boldTappable: true,
        coversMenu: false,
        wouldCoverMenu: true,
        coversLine: false,
        inWindow: true,
      };
      expect(r.conflicts).toEqual([
        { viewport: 1180, ...good },
        { viewport: 430, ...good },
      ]);
    },
    CASE_MS,
  );
});
