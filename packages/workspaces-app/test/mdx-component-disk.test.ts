/**
 * A file changed on disk while a person edits in a component. The server
 * replaces the tag's block whole, in one transaction. The page carries the open
 * edit to the tag that came in its place when there is no doubt which that is,
 * and otherwise says that the edit ended or that the words are not saved.
 */
import { prose } from '@claude-workspaces/core';
import type { ComponentSource } from '@claude-workspaces/core/mdx-component-runtime';
import { componentBuildsMap, componentInputs } from '@claude-workspaces/core/mdx-components';
import type { Editor } from '@tiptap/core';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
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
  replace,
  settle,
  twoPages,
  useSourcePages,
} from './mdx-component-source-pages.ts';
import { endOf, shown, type } from './rich-text-harness.ts';

useSourcePages();

const PIER = 'The ferry leaves the pier at noon.';
const MILL = 'Harborlight mill grinds barley.';
const step = (words: string) => `<Step>\n${words}\n</Step>\n`;
const TAG = `<Story id="ferry">\n${step(PIER)}${step(MILL)}</Story>`;
const DUSK = TAG.replace('noon', 'dusk');
const NOT_SAVED =
  'This text was changed, moved or taken out of the doc, so what is typed here is not saved.';
const GONE = { ok: false, error: 'this component is no longer in the doc' };

/** The server reads `markdown` off disk into its doc (`file-binding.ts`). */
function applyFile(ydoc: Y.Doc, markdown: string): void {
  const read = prose.readMarkdown(markdown, { mdx: true });
  ydoc.transact(() => prose.applyReadMarkdown(prose.getProseFragment(ydoc), read), 'file-watch');
}

/** What the doc writes for `markdown`. */
const written = (markdown: string) => prose.normalizeMarkdown(markdown, { mdx: true });
const host = (name: string) => on(name).at(-1)?.host as HTMLElement;
const status = (name: string) => {
  const el = host(name).querySelector<HTMLElement>('.cw-rich-status');
  return el?.hidden ? '' : el?.textContent;
};

/** The doc's editor on `words` of the tag, in the page's component. */
function openOn(source: ComponentSource, words: string, name = 'mine'): Editor {
  const at = source.text().indexOf(words);
  source.setEditing(true);
  source.richText?.(host(name), source.range(at, at + words.length));
  const dom = host(name).querySelector('.ProseMirror') as HTMLElement & { editor: Editor };
  return dom.editor;
}

describe('a file changed on disk while a component is edited', () => {
  const many = Array.from({ length: 8 }, (_, i) => `Riverbend line ${i}.`);
  const herons = step('Saltmarsh herons nest.');
  const ABOVE = TAG.replace(step(MILL), herons + step(MILL));
  const BELOW = TAG.replace(step(MILL), step(MILL) + herons);
  const OARS = '<Pier id="oars">Oars.</Pier>';

  it.each<[string, string[], string[]]>([
    ['in a step above', [TAG], [DUSK]],
    ['putting a step right above', [TAG], [ABOVE]],
    ['putting a step right below', [TAG], [BELOW]],
    ['in the steps above and below at once', [TAG], [BELOW.replace('noon', 'dusk')]],
    ['above and below the tag', ['Above.', TAG, 'Below.'], ['New.', TAG, 'Below.', 'Last.']],
    ['in all of them', ['Above.', TAG, 'Below.'], ['New.', 'Above it.', DUSK, 'Last.']],
    ['taking out many blocks above', [...many, TAG, 'Below.'], [DUSK, 'Below it.']],
    ['putting many above', [TAG], [...many, DUSK]],
    ['putting another component above', ['Above.', TAG], ['Above.', OARS, DUSK]],
    ['putting another component below', [TAG, 'Below.'], [DUSK, OARS, 'Below it.']],
    ['taking out a component above', [OARS, 'Above.', TAG], ['Above, now.', DUSK]],
    ['moving a block from below above', ['Above.', TAG, 'Below.'], ['Below.', 'Above.', TAG]],
    [
      'putting a heading above that is below too',
      ['Above.', TAG, '## Notes', 'End.'],
      ['## Notes', 'Above.', DUSK, '## Notes', 'The end.'],
    ],
    ['turning a component above to words', [OARS, TAG], ['Oars.', DUSK]],
  ])('%s: the edit stays open, and the next key is saved', async (_name, was, next) => {
    const cleaned: string[] = [];
    hooks.onMount = (m: Mounted) => () => cleaned.push(m.page);
    const { mine, theirs, mySource } = await drawn(docOf(...was), TAG);
    const editor = openOn(mySource, MILL);
    const { dom } = editor.view;
    type(editor, ' Oats', endOf(editor, 'barley'));
    const drew = on('mine').length;
    const typed = (s: string) => s.replace('barley', 'barley Oats');
    // The drawing's place in the page is never let go, which would lose focus.
    const cut: Node[] = [];
    const watch = new MutationObserver((all) => {
      for (const m of all) cut.push(...m.removedNodes);
    });
    watch.observe(document.body, { childList: true, subtree: true });
    applyFile(theirs, typed(docOf(...next)));
    file(mine, mySource.text(), 'b');
    await drain();
    watch.disconnect();
    expect(cut.some((n) => n.contains(dom))).toBe(false);
    expect([on('mine').length, cleaned.includes('mine')]).toEqual([drew, false]);
    expect([dom.isConnected, editor.isDestroyed, editor.isEditable]).toEqual([true, false, true]);
    type(editor, ' too');
    expect(shown(editor)).toEqual(['Harborlight mill grinds barley Oats too.']);
    const want = written(docOf(...next).replace('barley', 'barley Oats too'));
    expect([md(mine), md(theirs)]).toEqual([want, want]);
  });

  it('twice, each time the edit goes on', async () => {
    const { mine, theirs, mySource } = await drawn(docOf(TAG), TAG);
    const editor = openOn(mySource, MILL);
    applyFile(theirs, docOf(DUSK));
    type(editor, ' Oats', endOf(editor, 'barley'));
    applyFile(theirs, md(theirs).replace('dusk', 'dawn'));
    type(editor, ' too');
    expect(md(mine)).toBe(
      written(docOf(TAG.replace('noon', 'dawn').replace('barley', 'barley Oats too'))),
    );
  });

  it('is told once, as somebody else’s, with the smallest change', async () => {
    const { theirs, mySource } = await drawn(docOf(TAG), TAG);
    mySource.setEditing(true);
    const at = TAG.indexOf(MILL);
    const range = mySource.range(at, at + MILL.length);
    const heard: unknown[] = [];
    mySource.on((text, by, changes) => heard.push([text, by, changes, range.text()]));
    applyFile(theirs, docOf(DUSK));
    const from = TAG.indexOf('noon');
    expect(heard).toEqual([[DUSK, 'elsewhere', [{ from, to: from + 4, insert: 'dusk' }], MILL]]);
  });

  it('is not taken back by undo, which holds only what was typed since', async () => {
    const { theirs, mySource } = await drawn(docOf(TAG), TAG);
    mySource.setEditing(true);
    insertBefore(mySource, 'barley', 'old ');
    applyFile(theirs, docOf(mySource.text().replace('noon', 'dusk')));
    const after = mySource.text();
    mySource.undo();
    expect(mySource.text()).toBe(after);
    insertBefore(mySource, 'barley', 'ripe ');
    mySource.undo();
    mySource.undo();
    expect(mySource.text()).toBe(after);
    mySource.redo();
    expect(mySource.text()).toBe(after.replace('barley', 'ripe barley'));
  });

  it('two people in the component both stay in, and both are saved', async () => {
    const { mine, theirs, mySource, theirSource } = await drawn(docOf('Above.', TAG), TAG);
    const alice = openOn(mySource, MILL);
    const bob = openOn(theirSource, PIER, 'theirs');
    const next = TAG.replace('<Story id="ferry">', '<Story id="ferry" pace={2}>');
    applyFile(theirs, docOf('Above it.', next));
    await drain();
    type(alice, ' Oats', endOf(alice, 'barley'));
    type(bob, ' sharp', endOf(bob, 'noon'));
    const want = next.replace('barley', 'barley Oats').replace('noon', 'noon sharp');
    expect([on('mine').length, on('theirs').length]).toEqual([1, 1]);
    expect([md(mine), md(theirs)]).toEqual([
      written(docOf('Above it.', want)),
      written(docOf('Above it.', want)),
    ]);
  });

  it('the newest build draws once the edit is done', async () => {
    const { mine, theirs, mySource } = await drawn(docOf(TAG), TAG);
    mySource.setEditing(true);
    applyFile(theirs, docOf(DUSK));
    file(mine, DUSK, 'b');
    await drain();
    expect(on('mine').map((m) => m.hash)).toEqual(['a']);
    mySource.setEditing(false);
    await settle(() => on('mine').length === 2);
    expect(on('mine').map((m) => m.hash)).toEqual(['a', 'b']);
    expect(on('mine').at(-1)?.source?.text()).toBe(DUSK);
  });
});

describe('two components in one doc', () => {
  const PIER_IMPORT = "import Pier from './components/pier.tsx'";
  const OARS = '<Pier id="oars">\nOars by noon.\n</Pier>';
  const RULE = '---';
  const PHOTO = '![Harborlight](/harborlight.png)';

  /** Two pages on `blocks`, and the page's own mount of each component. */
  const both = async (...blocks: string[]) => {
    const pages = twoPages(docOf(PIER_IMPORT, ...blocks));
    const inputs = componentInputs(docOf(PIER_IMPORT, OARS, TAG).trim().split('\n\n').slice(1));
    expect(inputs).toHaveLength(2);
    for (const { key } of inputs)
      componentBuildsMap(pages.mine).set(key, { hash: 'a'.repeat(32), at: Date.now() });
    await settle(() => on('mine').length === 2 && on('theirs').length === 2);
    const of = (tag: string) => on('mine').find((m) => m.source?.text() === tag) as Mounted;
    return { ...pages, pier: of(OARS), story: of(TAG) };
  };

  it('both edits go on when one change of the file replaces both', async () => {
    const pages = await both('Above.', OARS, 'Between.', TAG, '## Notes', 'End.');
    const { mine, theirs, pier, story } = pages;
    const [one, two] = [pier.source, story.source] as [ComponentSource, ComponentSource];
    one.setEditing(true);
    two.setEditing(true);
    const LATE = OARS.replace('noon', 'dusk');
    const onDisk = (oars: string, tag: string) =>
      docOf(PIER_IMPORT, '## Notes', 'Above.', oars, 'Between, now.', tag, '## Notes', 'The end.');
    applyFile(theirs, onDisk(LATE, DUSK));
    await drain();
    expect([on('mine').length, pier.host.isConnected, story.host.isConnected]).toEqual([
      2,
      true,
      true,
    ]);
    insertBefore(one, 'Oars', 'New ');
    insertBefore(two, 'barley', 'old ');
    expect(md(mine)).toBe(
      written(onDisk(LATE.replace('Oars', 'New Oars'), DUSK.replace('barley', 'old barley'))),
    );
  });

  it('typing in one leaves every other block’s drawing alone, also after a file change', async () => {
    const around = [OARS, PHOTO, RULE, 'Above.', TAG, RULE, PHOTO];
    const { mine, theirs, a, story } = await both(...around, 'Below.');
    const source = story.source as ComponentSource;
    const { dom } = a.editor.view;
    const own = story.host.closest('.mdx-block') as HTMLElement;
    source.setEditing(true);
    /** The decorations ProseMirror last drew each other block with: a new list
     *  when it was asked to draw the block again. */
    const drawnWith = () =>
      [...dom.children]
        .filter((el) => el !== own)
        .map(
          (el) => (el as unknown as { pmViewDesc: { outerDeco: unknown } }).pmViewDesc.outerDeco,
        );
    const typeKeys = async () => {
      // Empty paragraphs on both sides, which markdown cannot hold.
      const blocks = prose.getProseFragment(mine);
      const at = blocks.toArray().findIndex((b) => b.toString().includes('ferry'));
      blocks.insert(at + 1, [new Y.XmlElement('paragraph')]);
      blocks.insert(at, [new Y.XmlElement('paragraph')]);
      await drain();
      const was = drawnWith();
      const touched: Node[] = [];
      const watch = new MutationObserver((all) => {
        for (const m of all) if (!own.contains(m.target)) touched.push(m.target);
      });
      watch.observe(dom, {
        childList: true,
        subtree: true,
        attributes: true,
        characterData: true,
      });
      for (const key of 'oats ') expect(insertBefore(source, 'barley', key)).toEqual({ ok: true });
      await drain();
      watch.disconnect();
      expect(touched).toEqual([]);
      const now = drawnWith();
      expect(now.length).toBe(was.length);
      expect(now.every((list, i) => list === was[i])).toBe(true);
    };
    await typeKeys();
    applyFile(theirs, docOf(PIER_IMPORT, OARS, RULE, 'New.', source.text(), PHOTO, RULE, 'Last.'));
    await drain();
    expect(source.canWrite).toBe(true);
    await typeKeys();
    expect(source.text()).toContain('oats oats barley');
    expect(on('mine')).toHaveLength(2);
  });
});

describe('two equal tags in one doc', () => {
  const TWICE = docOf(TAG, 'Saltmarsh notes.', TAG);
  const both = async () => {
    const pages = await drawn(TWICE, TAG);
    await settle(() => on('mine').length === 2);
    const [first, second] = on('mine').sort((x, y) =>
      x.host.compareDocumentPosition(y.host) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1,
    );
    return {
      ...pages,
      first: first?.source as ComponentSource,
      second: second?.source as ComponentSource,
    };
  };

  it.each(['first', 'second'] as const)(
    'the edit in one goes on when the file changes the %s',
    async (which) => {
      const pages = await both();
      const { mine, theirs, first, second } = pages;
      const tags: Record<'first' | 'second', string> = { first: TAG, second: TAG };
      tags[which] = DUSK;
      first.setEditing(true);
      second.setEditing(true);
      applyFile(theirs, docOf(tags.first, 'Saltmarsh notes.', tags.second));
      await drain();
      expect([first.text(), second.text()]).toEqual([tags.first, tags.second]);
      insertBefore(first, 'barley', 'old ');
      insertBefore(second, 'barley', 'ripe ');
      expect(md(mine)).toBe(
        written(
          docOf(
            tags.first.replace('barley', 'old barley'),
            'Saltmarsh notes.',
            tags.second.replace('barley', 'ripe barley'),
          ),
        ),
      );
    },
  );

  it('the edit goes on in its own when the file puts the other above', async () => {
    const { mine, theirs, mySource } = await drawn(docOf('Above.', TAG, 'Below.'), TAG);
    const editor = openOn(mySource, MILL);
    applyFile(theirs, docOf(TAG, 'Above.', TAG, 'Below it.'));
    await settle(() => on('mine').length === 2);
    type(editor, ' Oats', endOf(editor, 'barley'));
    const typed = TAG.replace('barley', 'barley Oats');
    expect(md(mine)).toBe(written(docOf(TAG, 'Above.', typed, 'Below it.')));
    expect([editor.view.dom.isConnected, document.querySelectorAll('.cw-rich').length]).toEqual([
      true,
      1,
    ]);
  });

  it('the edit ends when the file changes both, and writes in neither', async () => {
    const { mine, theirs, first } = await both();
    first.setEditing(true);
    const next = docOf(DUSK, 'Saltmarsh notes.', TAG.replace('noon', 'dawn'));
    applyFile(theirs, next);
    await drain();
    expect([first.canWrite, first.edit([{ from: 0, to: 0, insert: 'x' }])]).toEqual([false, GONE]);
    expect(md(mine)).toBe(written(next));
  });
});

describe('what is gone from the file', () => {
  it.each<[string, string[]]>([
    ['taken out', ['Above.', 'Below.']],
    ['put in another place', ['Above.', 'Below.', DUSK]],
    ['made another component', ['Above.', DUSK.replaceAll('Story', 'Pier'), 'Below.']],
  ])('a component %s: its cleanup runs, and it is told why', async (_name, next) => {
    // What the component can read as its cleanup runs, where it decides
    // whether the words it holds are safe.
    const cleaned: unknown[] = [];
    hooks.onMount = (m) => () => {
      if (m.page === 'mine') cleaned.push([range.gone, m.source?.canWrite, m.source?.saved()]);
    };
    const { mine, theirs, mySource } = await drawn(docOf('Above.', TAG, 'Below.'), TAG);
    const at = TAG.indexOf(MILL);
    const range = mySource.range(at, at + MILL.length);
    mySource.setEditing(true);
    applyFile(theirs, docOf(...next));
    await drain();
    expect(cleaned).toEqual([[true, false, false]]);
    expect(mySource.edit([{ from: 0, to: 0, insert: 'x' }])).toEqual(GONE);
    expect(md(mine)).toBe(written(docOf(...next)));
    expect(document.body.classList.contains('component-editing')).toBe(false);
  });

  it.each<[string, string]>([
    ['changed', TAG.replace('grinds', 'always grinds')],
    ['added to', TAG.replace('barley.', 'barley. And rye.')],
    ['taken out', TAG.replace(step(MILL), step('Saltmarsh herons nest.'))],
    ['made two of, with one right above', TAG.replace(step(MILL), step(MILL) + step(MILL))],
  ])('the open words, %s: they stay on show as not saved', async (_name, next) => {
    const { mine, theirs, mySource } = await drawn(docOf(TAG), TAG);
    const at = TAG.indexOf(MILL);
    const range = mySource.range(at, at + MILL.length);
    const other = mySource.range(TAG.indexOf(PIER), TAG.indexOf(PIER) + PIER.length);
    expect(range.gone).toBe(false);
    const editor = openOn(mySource, MILL);
    applyFile(theirs, docOf(next));
    await drain();
    expect([range.gone, range.text(), other.gone, other.text()]).toEqual([true, '', false, PIER]);
    expect([on('mine').length, editor.isDestroyed, editor.isEditable]).toEqual([1, false, false]);
    expect([shown(editor), status('mine')]).toEqual([[MILL], NOT_SAVED]);
    type(editor, ' Oats', endOf(editor, 'barley'));
    expect(md(mine)).toBe(written(docOf(next)));
    // The rest of the component is still there to edit.
    expect(insertBefore(mySource, 'noon', 'high ')).toEqual({ ok: true });
  });

  it('words opened once they are gone take no typing, and say why', async () => {
    const { mine, theirs, mySource } = await drawn(docOf(TAG), TAG);
    mySource.setEditing(true);
    const at = TAG.indexOf(MILL);
    const range = mySource.range(at, at + MILL.length);
    const next = docOf(TAG.replace('grinds', 'always grinds'));
    applyFile(theirs, next);
    mySource.richText?.(host('mine'), range);
    const dom = host('mine').querySelector('.ProseMirror') as HTMLElement & { editor: Editor };
    expect([dom.editor.isEditable, status('mine')]).toEqual([false, NOT_SAVED]);
    expect(md(mine)).toBe(written(next));
  });

  it('words a person deleted are not: the next key still lands', async () => {
    const { mine, mySource } = await drawn(docOf(TAG), TAG);
    const at = TAG.indexOf(MILL);
    const range = mySource.range(at, at + MILL.length);
    replace(mySource, MILL, '');
    expect(range.gone).toBe(false);
    mySource.edit([{ from: range.from, to: range.to, insert: 'Oars.' }]);
    expect(range.text()).toBe('Oars.');
    expect(md(mine)).toContain(step('Oars.'));
  });
});

describe('keys typed as the file changes', () => {
  it('are shown as not saved when the server had read the file before them', async () => {
    const { mine, theirs, cut, join, mySource } = await drawn(docOf(TAG), TAG);
    const editor = openOn(mySource, MILL);
    cut();
    type(editor, ' Oats', endOf(editor, 'barley'));
    applyFile(theirs, docOf(DUSK));
    join();
    await drain();
    expect(md(mine)).toBe(written(docOf(DUSK)));
    expect(md(theirs)).toBe(md(mine));
    expect([shown(editor), status('mine')]).toEqual([
      ['Harborlight mill grinds barley Oats.'],
      NOT_SAVED,
    ]);
    expect([editor.isDestroyed, editor.isEditable]).toEqual([false, false]);
  });

  it('are saved in the words a person opens after that', async () => {
    const { mine, theirs, mySource } = await drawn(docOf(TAG), TAG);
    openOn(mySource, MILL);
    applyFile(theirs, docOf(TAG.replace('grinds', 'mills')));
    mySource.setEditing(false);
    host('mine').replaceChildren();
    const editor = openOn(mySource, PIER);
    type(editor, ' sharp', endOf(editor, 'noon'));
    expect(md(mine)).toContain('at noon sharp.');
  });
});
