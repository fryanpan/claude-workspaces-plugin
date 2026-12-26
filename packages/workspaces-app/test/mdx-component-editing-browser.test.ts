/**
 * A component that edits its own tag, on two real doc pages at once: every
 * key typed on both is kept, on the pages and in the file, no build replaces
 * the component meanwhile, one page's undo leaves the other's words, and the
 * corner buttons step aside at 430 wide and stay at 1180x820. A file changed
 * on disk leaves an open edit open, and a tag taken out of the file ends it.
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
const NOT_SAVED =
  'This text was changed, moved or taken out of the doc, so what is typed here is not saved.';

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
      expect(r.lost).toEqual([[], []]);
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
    'stays open when the file changes on disk, in its own tag and around it',
    () => {
      const { file, ...page } = r.changed;
      expect(page).toEqual({
        draws: 0,
        sameBox: true,
        focused: true,
        box: `${UNDONE}!`,
        undone: UNDONE,
      });
      expect(file).toBe(`# Harborlight ferry

The new log.

Two boats now.

import Story from './parts/story.tsx'
import Plain from './parts/plain.tsx'
import Steps from './parts/steps.tsx'

<Story id="ferry" pace={2}>${UNDONE}!</Story>

<Plain id="pier" />

<Steps id="mill">
<p>The pier opens at noon.</p>
<p>The mill grinds barley.</p>
<p>Herons nest on the roof.</p>
</Steps>

Saltmarsh notes below.
`);
    },
    CASE_MS,
  );

  it(
    'keeps the doc’s editor, its focus and its caret when other steps change on disk',
    () => {
      const { around } = r.follow;
      const both = 'The mill old grinds barley daily.';
      expect(around).toEqual({
        alice: { same: true, focused: true, caret: 'The mill'.length },
        bob: { same: true, focused: true, caret: 'The mill grinds barley'.length },
        draws: [0, 0],
        saved: both,
        shown: [both, both],
      });
    },
    CASE_MS,
  );

  it(
    'loses no key typed as the file changes without saying so',
    () => {
      const { file, shown, status, keys } = r.follow.racing;
      expect(keys).toBeGreaterThan(5);
      expect(status === '' ? file : status).toBe(status === '' ? shown : NOT_SAVED);
    },
    CASE_MS,
  );

  it(
    'keeps the words of a step the file changed on show, as not saved',
    () => {
      expect(r.follow.changed).toEqual({
        shown: 'as they were',
        status: NOT_SAVED,
        editable: false,
        saved: 'the file’s',
      });
    },
    CASE_MS,
  );

  it(
    'closes when its tag is taken out of the file, and is told why it may not write',
    () => {
      const { file, ...page } = r.gone;
      expect(page).toEqual({
        cleanups: 1,
        boxes: 0,
        canWrite: false,
        edit: { ok: false, error: 'this component is no longer in the doc' },
      });
      expect(file).not.toContain('<Story');
      expect(file).toContain('<Plain id="pier" />');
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
