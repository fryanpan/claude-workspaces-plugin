/**
 * A nest the composer asks for is refused when it would put a note under a
 * lead it is not part of: a bullet above its lead (a question under the
 * answer that came after it), or one sharing no word with a lead that is a
 * point of its own.
 *
 * All fixtures are synthetic. The repo is public.
 */
import { describe, expect, test } from 'bun:test';
import type { prose } from '@claude-workspaces/core';
import { guardNestEdits } from '../src/notes-nest-guard.ts';

function item(id: string, text: string): prose.OutlineEntry {
  return { id, kind: 'listItem', nodeName: 'listItem', text, depth: 0 } as prose.OutlineEntry;
}

const outline: prose.OutlineEntry[] = [
  { id: 'h', kind: 'heading', nodeName: 'heading', level: 2, text: 'Notes page layout' },
  item('t', '[@Alice](speaker:A?t=0): Keep the raw transcript at the bottom of the doc, collapsed'),
  item('b', '[@Bob](speaker:B?t=2): Remove the plan and review buttons from the header'),
  item('q', '[@Alice](speaker:A?t=4) Should the notes show a timestamp on every bullet?'),
  item('r', '[@Bob](speaker:B?t=5) Timestamps only belong in the raw transcript'),
  item('c', 'Collapsed transcript stays closed on reload'),
  item('f', 'Ferry'),
  item('x', 'Export menu moves right'),
  item('p', 'People lose the remote between the cushions every evening'),
  item('l', 'A locator beep would need a speaker in the case'),
];

describe('guardNestEdits', () => {
  test('keeps an unrelated ask out from under an ask that is a point of its own', () => {
    const { edits, refused } = guardNestEdits(
      [{ op: 'nest_blocks', leadBlockId: 't', blockIds: ['b'] }],
      outline,
    );
    expect(edits).toEqual([]);
    expect(refused).toEqual(['kept b out of a nest under t: no word in common']);
  });

  test('never reads a shared speaker tag or link as a shared word', () => {
    // Both notes carry `speaker:` hrefs; the words "speaker", "t" and the
    // turn numbers are packaging and must not license the nest.
    const { edits } = guardNestEdits(
      [{ op: 'nest_blocks', leadBlockId: 't', blockIds: ['b'] }],
      outline,
    );
    expect(edits).toHaveLength(0);
  });

  test('keeps a question out from under the answer that came after it', () => {
    const { edits, refused } = guardNestEdits(
      [{ op: 'nest_blocks', leadBlockId: 'r', blockIds: ['q'] }],
      outline,
    );
    expect(edits).toEqual([]);
    expect(refused[0]).toContain('which comes after it');
  });

  test('lets a related point join its lead, and keeps the rest of a nest', () => {
    const { edits, refused } = guardNestEdits(
      [{ op: 'nest_blocks', leadBlockId: 't', blockIds: ['c', 'b'] }],
      outline,
    );
    expect(edits).toEqual([{ op: 'nest_blocks', leadBlockId: 't', blockIds: ['c'] }]);
    expect(refused).toHaveLength(1);
  });

  test('a short lead is a topic label, and anything may go under it', () => {
    const { edits } = guardNestEdits(
      [{ op: 'nest_blocks', leadBlockId: 'f', blockIds: ['x'] }],
      outline,
    );
    expect(edits).toEqual([{ op: 'nest_blocks', leadBlockId: 'f', blockIds: ['x'] }]);
  });

  test('passes every other edit, and a lead the outline does not show, through', () => {
    const other: prose.BlockEdit[] = [
      { op: 'insert_at_end', markdown: '- a note' },
      { op: 'nest_blocks', leadBlockId: 'gone', blockIds: ['b'] },
    ];
    expect(guardNestEdits(other, outline).edits).toEqual(other);
  });

  test('a lead that states a point gathers its topic, shared words or not', () => {
    const { edits } = guardNestEdits(
      [{ op: 'nest_blocks', leadBlockId: 'p', blockIds: ['l'] }],
      outline,
    );
    expect(edits).toEqual([{ op: 'nest_blocks', leadBlockId: 'p', blockIds: ['l'] }]);
  });
});
