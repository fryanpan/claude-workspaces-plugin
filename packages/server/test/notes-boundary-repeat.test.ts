/**
 * A point said again at the start of the next tick ("Yes, decisions first and
 * then the open questions") is not written a second time: the note the
 * previous write added already carries it, and the voice that repeated it
 * joins that note.
 *
 * All fixtures are synthetic. The repo is public.
 */
import { describe, expect, test } from 'bun:test';
import type { prose } from '@claude-workspaces/core';
import { dropBoundaryRepeats, restates } from '../src/notes-boundary-repeat.ts';

const outline: prose.OutlineEntry[] = [
  {
    id: 's',
    kind: 'listItem',
    nodeName: 'listItem',
    depth: 0,
    text: '@Alice Summary at the top lists decisions first, then open questions',
  } as prose.OutlineEntry,
  {
    id: 'old',
    kind: 'listItem',
    nodeName: 'listItem',
    depth: 0,
    text: 'Export menu moves to the right side of the toolbar',
  } as prose.OutlineEntry,
];

describe('restates', () => {
  test('a reworded repeat restates its note', () => {
    expect(
      restates(
        '- [@Bob](speaker:B?t=7) Summary: decisions first, then the open questions',
        outline[0]?.text ?? '',
      ),
    ).toBe(true);
  });

  test('the opposite of a note does not restate it', () => {
    expect(
      restates(
        '- The summary does not list decisions first or open questions',
        outline[0]?.text ?? '',
      ),
    ).toBe(false);
  });

  test('a corrected day is not a repeat', () => {
    expect(
      restates(
        '- Ship the permit survey to the county on Friday',
        'Ship the permit survey to the county on Monday',
      ),
    ).toBe(false);
  });

  test('a new owner is not a repeat', () => {
    expect(
      restates(
        '- [@Alice](speaker:A?t=9) Alice will review the draft survey questions',
        'Bob will draft the survey questions',
      ),
    ).toBe(false);
  });

  test('CONTROL: the same day and owner said again is a repeat', () => {
    expect(
      restates(
        '- Bob will draft the survey questions by Friday',
        'Bob will draft the survey questions on Friday',
      ),
    ).toBe(true);
  });

  test('a new point sharing two words is not a repeat', () => {
    expect(restates('- Open questions get their own heading', outline[0]?.text ?? '')).toBe(false);
  });
});

describe('dropBoundaryRepeats', () => {
  const repeat: prose.BlockEdit = {
    op: 'insert_under_heading',
    headingId: 'h',
    markdown:
      '- [@Bob](speaker:B?t=7) Summary: decisions first, then the open questions\n- [@Bob](speaker:B?t=7) Dates use the long form',
  };

  test('drops the repeat, keeps the new point, and hands back the voice', () => {
    const out = dropBoundaryRepeats([repeat], outline, new Set(['s']));
    expect(out.dropped).toBe(1);
    expect(out.edits).toEqual([
      {
        op: 'insert_under_heading',
        headingId: 'h',
        markdown: '- [@Bob](speaker:B?t=7) Dates use the long form',
      },
    ]);
    expect(out.voices).toEqual([{ blockId: 's', name: 'Bob', href: 'speaker:B?t=7' }]);
  });

  test('compares only against what the previous write added', () => {
    // The same note, but written several ticks ago: the whole-doc dedupe's
    // stricter bar decides that, not this one.
    const out = dropBoundaryRepeats([repeat], outline, new Set(['old']));
    expect(out.dropped).toBe(0);
    expect(out.edits).toEqual([repeat]);
  });

  test('a lead with points under it is a group being written, never a repeat', () => {
    const group: prose.BlockEdit = {
      op: 'insert_at_end',
      markdown:
        '- Summary at the top: decisions first, then open questions\n  - Dates use the long form',
    };
    expect(dropBoundaryRepeats([group], outline, new Set(['s'])).dropped).toBe(0);
  });

  test('a note the batch deletes is not compared against: that is a move, not a repeat', () => {
    // The dedupe moves a restated note by writing it anew and deleting the
    // old copy; dropping the new copy here would lose both.
    const moved: prose.BlockEdit[] = [repeat, { op: 'delete_block', blockId: 's' }];
    const out = dropBoundaryRepeats(moved, outline, new Set(['s']));
    expect(out.dropped).toBe(0);
    expect(out.edits).toEqual(moved);
  });
});
