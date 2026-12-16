/**
 * The notes written while only one voice had been heard carry no name, since
 * a solo meeting is shown no voices. When a second voice arrives, those notes
 * are tagged with the first voice, so every bullet says who said it.
 *
 * All fixtures are synthetic. The repo is public.
 */
import { describe, expect, test } from 'bun:test';
import { findSpeakerTags, prose } from '@claude-workspaces/core';
import * as Y from 'yjs';
import { NOTES_AUTHOR_ID, applyNotesBlockEdits } from '../src/notes-doc-access.ts';
import { addVoiceToNote, tagUntaggedNotes } from '../src/notes-speaker-backfill.ts';
import { oneDocStore } from './notes-doc-helpers.ts';

function written(markdown: string): Y.Doc {
  const ydoc = new Y.Doc();
  const store = oneDocStore('d', { ydoc, meta: { type: 'markdown' } });
  applyNotesBlockEdits(store, 'd', [{ op: 'insert_at_end', markdown }]);
  return ydoc;
}

const md = (ydoc: Y.Doc) => prose.serializeFragmentToMarkdown(prose.getProseFragment(ydoc));

function idOf(ydoc: Y.Doc, needle: string): string {
  const out: string[] = [];
  const walk = (el: Y.XmlElement | Y.XmlFragment): void => {
    for (const c of el.toArray()) {
      if (!(c instanceof Y.XmlElement)) continue;
      if (c.nodeName === 'listItem' && c.toString().includes(needle))
        out.push(prose.readBlockId(c) ?? '');
      walk(c);
    }
  };
  walk(prose.getProseFragment(ydoc));
  return out[0] ?? '';
}

describe('tagUntaggedNotes', () => {
  test('tags each untagged note of the note-taker with the first voice', () => {
    const ydoc = written(
      '## Layout\n\n- Keep the raw transcript at the bottom\n- [@Bob](speaker:B?t=2) Remove the plan buttons',
    );
    const ids = new Set([idOf(ydoc, 'raw transcript'), idOf(ydoc, 'plan buttons')]);
    const n = tagUntaggedNotes(
      ydoc,
      { label: 'A', name: 'Alice', turns: [0, 1] },
      NOTES_AUTHOR_ID,
      ids,
    );
    expect(n).toBe(1);
    const tags = findSpeakerTags(md(ydoc));
    expect(tags.map((t) => t.label).sort()).toEqual(['A', 'B']);
    expect(md(ydoc)).toContain('[@Alice](speaker:A?t=0,1): Keep the raw transcript');
  });

  test('leaves a note somebody else wrote alone', () => {
    const ydoc = written('- Keep the raw transcript at the bottom');
    const ids = new Set([idOf(ydoc, 'raw transcript')]);
    const voice = { label: 'A', name: 'Alice', turns: [0] };
    expect(tagUntaggedNotes(ydoc, voice, 'someone-else', ids)).toBe(0);
    expect(findSpeakerTags(md(ydoc))).toHaveLength(0);
  });

  test('leaves a note another meeting wrote alone, though it carries the same author', () => {
    const ydoc = written(
      '- An earlier meeting kept the ferry timetable\n- Keep the raw transcript at the bottom',
    );
    const ids = new Set([idOf(ydoc, 'raw transcript')]);
    const voice = { label: 'A', name: 'Alice', turns: [0] };
    expect(tagUntaggedNotes(ydoc, voice, NOTES_AUTHOR_ID, ids)).toBe(1);
    expect(md(ydoc)).toContain('- An earlier meeting kept the ferry timetable');
    expect(md(ydoc)).toContain('[@Alice](speaker:A?t=0): Keep the raw transcript');
  });
});

describe('addVoiceToNote', () => {
  test('adds the voice that repeated a note, once', () => {
    const ydoc = written('- [@Alice](speaker:A?t=0) Keep the raw transcript at the bottom');
    const id = idOf(ydoc, 'raw transcript');
    const bob = { name: 'Bob', href: 'speaker:B?t=1' };
    expect(addVoiceToNote(ydoc, id, bob, NOTES_AUTHOR_ID)).toBe(true);
    expect(addVoiceToNote(ydoc, id, bob, NOTES_AUTHOR_ID)).toBe(false);
    expect(findSpeakerTags(md(ydoc)).map((t) => t.label)).toEqual(['B', 'A']);
  });
});
