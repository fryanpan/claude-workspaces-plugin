import { prose } from '@claude-workspaces/core';
import type { Editor } from '@tiptap/core';
import { afterEach, describe, expect, it } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { type EditorHandle, createEditor } from '../src/editor.ts';
import { closeAll, endOf, mountOn, type } from './rich-text-harness.ts';

/**
 * `**bold**`, `*italic*` and the other marks typed as characters, in the
 * doc's editor and in a component's: words between two marks become the
 * style, and a mark with a space inside it stays the characters typed.
 */

let doc: { handle: EditorHandle; ydoc: Y.Doc } | null = null;

afterEach(() => {
  doc?.handle.destroy();
  doc = null;
  closeAll();
});

function docEditor(): Editor {
  const ydoc = new Y.Doc();
  prose.getProseFragment(ydoc).push(prose.parseMarkdownBlocks('Sum'));
  const parent = document.createElement('div');
  document.body.appendChild(parent);
  const handle = createEditor({ parent, ydoc, awareness: new Awareness(ydoc), editable: true });
  doc = { handle, ydoc };
  return handle.editor;
}

/** The first line as runs: each run's words, and its marks when it has any. */
function runs(editor: Editor): string[] {
  const out: string[] = [];
  editor.state.doc.firstChild?.forEach((n) => {
    const marks = n.marks.map((m) => m.type.name).join('+');
    out.push(marks ? `${marks}:${n.text}` : (n.text ?? ''));
  });
  return out;
}

const PLAIN = [
  '2 * 3 * 4',
  '5 ** 4 ** 3',
  'a _ b _ c',
  'a __ b __ c',
  'x ~~ y ~~ z',
  '** four**',
  '**four **',
  '* four*',
  '_four _',
  '~~four ~~',
];

for (const [name, open] of [
  ['the doc’s editor', docEditor],
  ['a component’s editor', () => mountOn('Sum').editor],
] as Array<[string, () => Editor]>) {
  describe(`typed in ${name}`, () => {
    it.each(PLAIN)('`%s` stays as typed', (text) => {
      const editor = open();
      type(editor, ` ${text}`, endOf(editor, 'Sum'));
      expect(runs(editor)).toEqual([`Sum ${text}`]);
    });

    it.each([
      ['**two words**', 'bold:two words'],
      ['__two words__', 'bold:two words'],
      ['*two words*', 'italic:two words'],
      ['_two words_', 'italic:two words'],
      ['~~two words~~', 'strike:two words'],
      ['**a**', 'bold:a'],
      ['*a*', 'italic:a'],
    ])('`%s` is styled', (text, run) => {
      const editor = open();
      type(editor, ` ${text}`, endOf(editor, 'Sum'));
      expect(runs(editor)).toEqual(['Sum ', run]);
    });
  });
}

it('a component stores the characters so they read back as typed', () => {
  const { source, editor } = mountOn('Sum');
  type(editor, ' 5 ** 4 ** 3', endOf(editor, 'Sum'));
  expect(runs(mountOn(source.text()).editor)).toEqual(['Sum 5 ** 4 ** 3']);
});

it('a pasted line with spaces inside the marks is not styled in the doc', () => {
  const editor = docEditor();
  editor.commands.setTextSelection(endOf(editor, 'Sum'));
  editor.view.pasteText('s: 5 ** 4 ** 3 and 2 * 3 * 4');
  expect(runs(editor)).toEqual(['Sums: 5 ** 4 ** 3 and 2 * 3 * 4']);
});
