/**
 * A component that edits its own tag, on two real doc pages at once: every
 * key typed on both is kept, on the pages and in the file, no build replaces
 * the component meanwhile, one page's undo leaves the other's words, and the
 * corner buttons step aside at 430 wide and stay at 1180x820.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
import type { EditingReading } from './mdx-component-editing-browser-driver.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

const SUITE_MS = 200_000;
const SPAWN_MS = 180_000;
const CASE_MS = 60_000;

const TYPED = 'Alice says: The ferry runs hourly. Bob agrees.';
const UNDONE = 'The ferry runs hourly. Bob agrees.';

let r: EditingReading;

describe.skipIf(CHROME === null)('a component that edits its own tag, on two pages', () => {
  beforeAll(() => {
    const run = spawnSync(
      'bun',
      [join(import.meta.dirname, 'mdx-component-editing-browser-driver.ts')],
      { encoding: 'utf8', timeout: SPAWN_MS },
    );
    expect(run.status, run.stderr).toBe(0);
    r = JSON.parse(run.stdout.trim().split('\n').at(-1) ?? '') as EditingReading;
  }, SUITE_MS);

  it(
    'opens its own box from the block’s Edit, with the source left closed',
    () => {
      expect([r.button, r.boxOpen, r.sourceOpen]).toEqual(['Done', true, false]);
    },
    CASE_MS,
  );

  it(
    'opens the source from Edit for a component that offers no editing of its own',
    () => {
      const closed = { button: 'Edit', source: '' };
      const open = { button: 'Done', source: '<Plain id="pier" />' };
      expect(r.plain).toEqual([closed, open, closed]);
    },
    CASE_MS,
  );

  it(
    'keeps every key both pages typed at once, on both pages and in the file',
    () => {
      expect([r.alice, r.bob, r.disk]).toEqual([TYPED, TYPED, TYPED]);
    },
    CASE_MS,
  );

  it(
    'is not drawn again while it is edited, and the newest build draws after Done',
    () => {
      expect(r.drawsWhileEditing).toEqual([0, 0]);
      expect(r.drawnAfterDone).toBe(UNDONE);
    },
    CASE_MS,
  );

  it(
    'takes back only what its own page typed',
    () => {
      expect([r.aliceUndone, r.bobAfterUndo]).toEqual([UNDONE, UNDONE]);
    },
    CASE_MS,
  );

  it(
    'has the corner buttons out of its way at 430 wide, and as they were at 1180',
    () => {
      const shown = { pencil: true, mic: true };
      const hidden = { pencil: false, mic: false };
      expect(r.widths).toEqual([
        { viewport: 1180, before: shown, during: shown, after: shown, tapDuring: 'pencil' },
        { viewport: 430, before: shown, during: hidden, after: shown, tapDuring: 'page' },
      ]);
    },
    CASE_MS,
  );
});
