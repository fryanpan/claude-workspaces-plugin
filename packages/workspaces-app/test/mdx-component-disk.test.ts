/**
 * A file changed on disk while a person edits in a component: the drawing and
 * what is open in it stay, the change reaches the component as somebody
 * else's, and only a component or a passage that is really gone is refused.
 * The server applies a file as `applyFile` does here (`file-binding.ts`).
 */
import { prose } from '@claude-workspaces/core';
import type { ComponentSource } from '@claude-workspaces/core/mdx-component-runtime';
import type { Editor } from '@tiptap/core';
import { describe, expect, it } from 'vitest';
import type * as Y from 'yjs';
import {
  type Mounted,
  docOf,
  drain,
  drawn,
  file,
  hooks,
  insertBefore,
  md,
  on,
  useSourcePages,
} from './mdx-component-source-pages.ts';
import { endOf, shown, type } from './rich-text-harness.ts';

useSourcePages();

const PIER = 'The ferry leaves the pier at noon.';
const MILL = 'Harborlight mill grinds barley.';
const step = (words: string) => `<Step>\n${words}\n</Step>\n`;
const TAG = `<Story id="ferry">\n${step(PIER)}${step(MILL)}</Story>`;

/** The server reads `markdown` off disk into its doc, whose updates reach
 *  every page one transaction at a time. */
function applyFile(ydoc: Y.Doc, markdown: string): void {
  const read = prose.readMarkdown(markdown, { mdx: true });
  prose.applyReadMarkdown(prose.getProseFragment(ydoc), read, (step) =>
    ydoc.transact(step, 'file-watch'),
  );
}

/** What the doc writes for `markdown`. */
const written = (markdown: string) => prose.normalizeMarkdown(markdown, { mdx: true });
const host = (name: string) => on(name).at(-1)?.host as HTMLElement;

/** The doc's editor on `words` of the tag, in the page's component. */
function openOn(source: ComponentSource, words: string): Editor {
  const at = source.text().indexOf(words);
  source.setEditing(true);
  source.richText?.(host('mine'), source.range(at, at + words.length));
  const dom = host('mine').querySelector('.ProseMirror') as HTMLElement & { editor: Editor };
  return dom.editor;
}

describe('a file changed on disk while a component is edited', () => {
  const many = Array.from({ length: 8 }, (_, i) => `Riverbend line ${i}.`);
  const DUSK = TAG.replace('noon', 'dusk');
  const NEW_STEP = TAG.replace(step(MILL), step('Saltmarsh herons nest.') + step(MILL));

  it.each<[string, string[], string[]]>([
    ['in the tag, outside the open words', [TAG], [DUSK]],
    ['above and below the tag', ['Above.', TAG, 'Below.'], ['New.', TAG, 'Below.', 'Last.']],
    ['in all of them', ['Above.', TAG, 'Below.'], ['New.', 'Above it.', DUSK, 'Last.']],
    ['taking out many blocks above', [...many, TAG, 'Below.'], [DUSK, 'Below it.']],
    ['putting many above', [TAG], [...many, DUSK]],
    ['putting a step above the open one', [TAG], [NEW_STEP]],
    [
      'putting another component above',
      ['Above.', TAG],
      ['Above.', '<Story id="mill">Oars.</Story>', DUSK],
    ],
    [
      'taking out a component above',
      ['<Story id="mill">Oars.</Story>', 'Above.', TAG],
      ['Above, now.', DUSK],
    ],
  ])('%s: the edit stays open, and the next key is saved', async (_name, was, next) => {
    const cleaned: string[] = [];
    hooks.onMount = (m: Mounted) => () => cleaned.push(m.page);
    const { mine, theirs, mySource } = await drawn(docOf(...was), TAG);
    const editor = openOn(mySource, MILL);
    const dom = editor.view.dom;
    type(editor, ' Oats', endOf(editor, 'barley'));
    const drew = on('mine').length;
    const typed = (s: string) => s.replace('barley', 'barley Oats');
    applyFile(theirs, typed(docOf(...next)));
    file(mine, typed(DUSK), 'b');
    await drain();
    expect([on('mine').length, cleaned.includes('mine')]).toEqual([drew, false]);
    expect([dom.isConnected, editor.isDestroyed, editor.isEditable]).toEqual([true, false, true]);
    type(editor, ' too');
    expect(shown(editor)).toEqual(['Harborlight mill grinds barley Oats too.']);
    const want = docOf(...next).replace('barley', 'barley Oats too');
    expect([md(mine), md(theirs)]).toEqual([written(want), written(want)]);
  });

  it('inside the open words: the edit ends, and those words are not written over', async () => {
    const { mine, theirs, mySource } = await drawn(docOf(TAG), TAG);
    const editor = openOn(mySource, MILL);
    type(editor, ' Oats', endOf(editor, 'barley'));
    const next = docOf(TAG).replace(MILL, 'Harborlight mill always grinds barley Oats.');
    applyFile(theirs, next);
    expect([on('mine').length, editor.isDestroyed, editor.isEditable]).toEqual([1, false, false]);
    type(editor, ' too');
    expect(md(mine)).toBe(written(next));
  });

  it('is somebody else’s change, and no undo takes it back', async () => {
    const { theirs, mySource } = await drawn(docOf(TAG), TAG);
    mySource.setEditing(true);
    insertBefore(mySource, 'barley', 'old ');
    const heard: string[] = [];
    mySource.on((_text, by) => heard.push(by));
    applyFile(theirs, docOf(DUSK).replace('barley', 'old barley'));
    expect(new Set(heard)).toEqual(new Set(['elsewhere']));
    mySource.undo();
    mySource.undo();
    expect(mySource.text()).toBe(DUSK);
    mySource.redo();
    expect(mySource.text()).toBe(DUSK.replace('barley', 'old barley'));
  });

  it('undo of a deletion in words the file has replaced puts nothing back', async () => {
    const { theirs, mySource } = await drawn(docOf(TAG), TAG);
    const cut = (words: string) => {
      const from = mySource.text().indexOf(words);
      mySource.edit([{ from, to: from + words.length, insert: '' }]);
    };
    insertBefore(mySource, 'leaves', 'always ');
    const typed = mySource.text();
    cut(' grinds barley');
    const next = typed.replace(MILL, 'Saltmarsh herons nest.');
    applyFile(theirs, docOf(next));
    mySource.undo();
    // The older step is in words that stayed, so it is the one taken back.
    expect(mySource.text()).toBe(next.replace('always ', ''));
    mySource.redo();
    expect(mySource.text()).toBe(next);
  });

  it('undo of a deletion in words the file left alone puts them back', async () => {
    const { theirs, mySource } = await drawn(docOf(TAG), TAG);
    const from = TAG.indexOf(' grinds barley');
    mySource.edit([{ from, to: from + ' grinds barley'.length, insert: '' }]);
    applyFile(theirs, docOf(mySource.text().replace('noon', 'dusk')));
    mySource.undo();
    expect(mySource.text()).toBe(DUSK);
  });

  it.each([
    ['words a person replaced', 'grinds barley', 'mills oats', 'mills oats', 'mills rye'],
    ['words taken out', 'Harborlight mill ', '', '<Step>\ngrinds', '<Step>\nSaltmarsh grinds'],
  ])('undo of %s puts nothing beside what the file has there', async (_n, out, put, from, to) => {
    const { mySource, theirs } = await drawn(docOf(TAG), TAG);
    const at = mySource.text().indexOf(out);
    mySource.edit([{ from: at, to: at + out.length, insert: put }]);
    const next = mySource.text().replace(from, to);
    applyFile(theirs, docOf(next));
    mySource.undo();
    expect(mySource.text()).toBe(next);
  });

  it('undo of a step the file has since changed takes out no half of it', async () => {
    const { theirs, mySource } = await drawn(docOf(TAG), TAG);
    const at = TAG.indexOf('</Story>');
    // As a component writes it that compares the old text with the new: the
    // `<` of `</Story>` is the start of the new step.
    mySource.edit([{ from: at + 1, to: at + 1, insert: `${step('Herons nest.').slice(1)}<` }]);
    const next = mySource.text().replace('Herons', 'Gulls');
    applyFile(theirs, docOf(next));
    mySource.undo();
    expect(mySource.text()).toBe(next);
  });

  const list = (...words: string[]) =>
    `<Story items={[${words.map((w) => `"${w}"`).join(',')}]}>${PIER}</Story>`;
  it.each<[string, string, Array<[string, string]>, string, string]>([
    ['a new passage', TAG, [[MILL, `${MILL}\n\nHerons nest`]], ' nest', ' in the reeds'],
    ['the first string of a list', list(), [['[', '["Alice"']], '"Alice"', ',"Bob"'],
    [
      'a tag put around words',
      TAG,
      [
        ['</Step>\n<Step>\n', '</Step>\n<Step>\n<b>'],
        ['barley.', 'barley.</b>'],
      ],
      'mill',
      '</b> and <b>',
    ],
  ])('undo of %s leaves no half where somebody typed in it', async (_n, was, puts, at, typed) => {
    const { mySource, theirSource } = await drawn(docOf(was), was);
    mySource.edit(
      puts.map(([from, to]) => {
        const end = mySource.text().indexOf(from) + from.length;
        return { from: end, to: end, insert: to.slice(from.length) };
      }),
    );
    const from = theirSource.text().indexOf(at) + at.length;
    theirSource.edit([{ from, to: from, insert: typed }]);
    const next = mySource.text();
    expect(next).toContain(typed);
    mySource.undo();
    expect(mySource.text()).toBe(next);
  });

  it('undo puts words back when the file changed the next passage', async () => {
    const was = `<Story id="ferry">\n${PIER}\n\n${MILL}\n</Story>`;
    const { theirs, mySource } = await drawn(docOf(was), was);
    const from = was.indexOf(' at noon.');
    mySource.edit([{ from, to: from + ' at noon.'.length, insert: '' }]);
    applyFile(theirs, docOf(mySource.text().replace(MILL, 'Herons nest.')));
    mySource.undo();
    expect(mySource.text()).toBe(was.replace(MILL, 'Herons nest.'));
  });

  it('undo puts a step back beside one the file has put there', async () => {
    const { theirs, mySource } = await drawn(docOf(TAG), TAG);
    const from = TAG.indexOf(step(MILL));
    mySource.edit([{ from, to: from + step(MILL).length, insert: '' }]);
    const herons = step(PIER) + step('Herons nest.');
    applyFile(theirs, docOf(mySource.text().replace(step(PIER), herons)));
    mySource.undo();
    expect(mySource.text()).toBe(TAG.replace(step(PIER), herons));
  });

  it('undo puts back what a person took out beside words that were there', async () => {
    const { theirs, mySource } = await drawn(docOf(TAG), TAG);
    insertBefore(mySource, 'leaves', 'always ');
    const typed = mySource.text();
    const next = typed.replace(step(MILL), step('Saltmarsh herons nest.') + step(MILL));
    applyFile(theirs, docOf(next));
    const from = next.indexOf(step(MILL));
    mySource.edit([{ from, to: from + step(MILL).length, insert: '' }]);
    mySource.undo();
    expect(mySource.text()).toBe(next);
  });

  it('in one go with a component put above, as a page that was offline gets it', async () => {
    const { mine, theirs, mySource } = await drawn(docOf('Above.', TAG), TAG);
    const editor = openOn(mySource, MILL);
    theirs.transact(() => {
      const read = prose.readMarkdown(docOf('Above.', '<Story id="mill">Oars.</Story>', DUSK), {
        mdx: true,
      });
      prose.applyReadMarkdown(prose.getProseFragment(theirs), read);
    }, 'file-watch');
    await drain();
    expect([on('mine').length, editor.isDestroyed]).toEqual([1, false]);
    type(editor, ' Oats', endOf(editor, 'barley'));
    expect(md(mine)).toContain(DUSK.replace('barley', 'barley Oats'));
  });
});

describe('what is gone from the file', () => {
  it('a component: its cleanup runs, and it is told why it may not write', async () => {
    let cleaned = 0;
    hooks.onMount = (m) => () => {
      if (m.page === 'mine') cleaned++;
    };
    const { mine, theirs, mySource } = await drawn(docOf('Above.', TAG), TAG);
    const range = mySource.range(TAG.indexOf(MILL), TAG.indexOf(MILL) + MILL.length);
    mySource.setEditing(true);
    applyFile(theirs, docOf('Above.'));
    await drain();
    expect([cleaned, mySource.canWrite, range.gone]).toEqual([1, false, true]);
    expect(mySource.edit([{ from: 0, to: 0, insert: 'x' }])).toEqual({
      ok: false,
      error: 'this component is no longer in the doc',
    });
    expect(md(mine)).toBe(written(docOf('Above.')));
    expect(document.body.classList.contains('component-editing')).toBe(false);
  });

  it('the open words: their editor keeps them on show, says so, and writes nowhere', async () => {
    const { mine, theirs, mySource } = await drawn(docOf(TAG), TAG);
    const at = TAG.indexOf(MILL);
    const range = mySource.range(at, at + MILL.length);
    const other = mySource.range(TAG.indexOf(PIER), TAG.indexOf(PIER) + PIER.length);
    expect(range.gone).toBe(false);
    const editor = openOn(mySource, MILL);
    const next = docOf(TAG.replace(step(MILL), step('Saltmarsh herons nest every April.')));
    applyFile(theirs, next);
    expect([range.gone, range.text(), other.gone, other.text()]).toEqual([true, '', false, PIER]);
    expect([editor.isDestroyed, editor.isEditable]).toEqual([false, false]);
    expect(shown(editor)).toEqual([MILL]);
    const status = host('mine').querySelector<HTMLElement>('.cw-rich-status');
    expect([status?.hidden, status?.textContent]).toEqual([
      false,
      'This text was moved or taken out of the doc, so what is typed here is not saved.',
    ]);
    type(editor, ' Oats', endOf(editor, 'barley'));
    expect(md(mine)).toBe(written(next));
  });

  it('words a person deleted are not: the next key still lands', async () => {
    const { mine, mySource } = await drawn(docOf(TAG), TAG);
    const at = TAG.indexOf(MILL);
    const range = mySource.range(at, at + MILL.length);
    mySource.edit([{ from: at, to: at + MILL.length, insert: '' }]);
    expect(range.gone).toBe(false);
    mySource.edit([{ from: range.from, to: range.to, insert: 'Oars.' }]);
    expect(range.text()).toBe('Oars.');
    expect(md(mine)).toContain(step('Oars.'));
  });
});
