import { prose } from '@claude-workspaces/core';
import type { ComponentSource } from '@claude-workspaces/core/mdx-component-runtime';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { setDocSaved } from '../src/connection-state.ts';
import { planChanges } from '../src/mdx-component-source.ts';
import {
  DOC,
  TAG,
  TOUR,
  deleteBlock,
  docOf,
  drain,
  drawn,
  file,
  hooks,
  insertBefore,
  md,
  on,
  page,
  replace,
  settle,
  sourceOf,
  useSourcePages,
} from './mdx-component-source-pages.ts';

/**
 * A component reads and writes its own tag's source through the `source` it
 * is handed: writes from two pages merge, undo takes back only this page's,
 * two tags with one source each write their own, and a page that may only
 * read cannot write. Editing holds and the Edit button are in
 * `mdx-component-editing.test.ts`.
 */

useSourcePages();

describe('writing a component’s source', () => {
  it('reads the tag exactly, and writes it into the doc and the other page', async () => {
    const { mine, theirs, mySource, theirSource } = await drawn();
    expect(mySource.text()).toBe(TAG);
    expect(replace(mySource, 'hourly', 'every day')).toEqual({ ok: true });
    const next = TAG.replace('hourly', 'every day');
    expect(mySource.text()).toBe(next);
    expect(theirSource.text()).toBe(next);
    expect(md(mine)).toContain(next);
    expect(md(theirs)).toBe(md(mine));
  });

  it('keeps every word when both pages write before either hears of the other', async () => {
    const { mine, theirs, mySource, theirSource, cut, join } = await drawn();
    cut();
    for (const ch of 'old ') insertBefore(mySource, 'ferry runs', ch);
    for (const ch of ' and on Sunday') insertBefore(theirSource, '.</Story>', ch);
    // The same place, at the same time.
    insertBefore(mySource, 'hourly', 'Alice ');
    insertBefore(theirSource, 'hourly', 'Bob ');
    expect(mySource.text()).not.toBe(theirSource.text());
    join();
    expect(mySource.text()).toBe(theirSource.text());
    expect(md(mine)).toBe(md(theirs));
    const text = mySource.text();
    expect(text).toContain('The old ferry runs ');
    expect(text).toContain('Alice ');
    expect(text).toContain('Bob ');
    expect(text).toContain('hourly and on Sunday.</Story>');
  });

  it('says who changed the text', async () => {
    const { a, mySource, theirSource } = await drawn();
    const heard: string[] = [];
    const stop = mySource.on((text, by) => heard.push(`${by}: ${text.length - TAG.length}`));
    insertBefore(mySource, 'hourly', 'x');
    insertBefore(theirSource, 'hourly', 'y');
    mySource.undo();
    // Typed in the tag's open source on this same page: not this component.
    a.editor.view.dom.querySelector<HTMLElement>('.mdx-block.has-component .mdx-edit')?.click();
    const { view } = a.editor;
    view.dispatch(view.state.tr.insertText('z', view.state.selection.from));
    expect(heard).toEqual(['here: 1', 'elsewhere: 2', 'here: 1', 'elsewhere: 2']);
    stop();
    insertBefore(mySource, 'hourly', 'w');
    expect(heard).toHaveLength(4);
  });

  it('applies several changes at once, and refuses a bad set whole', async () => {
    const { mySource } = await drawn();
    const at = (w: string) => TAG.indexOf(w);
    const ok = mySource.edit([
      { from: at('hourly'), to: at('hourly') + 6, insert: 'daily' },
      { from: at('ferry runs'), to: at('ferry runs') + 5, insert: 'boat' },
    ]);
    expect(ok).toEqual({ ok: true });
    const now = TAG.replace('hourly', 'daily').replace('The ferry', 'The boat');
    expect(mySource.text()).toBe(now);
    for (const bad of [
      [{ from: 0, to: now.length + 1, insert: '' }],
      [{ from: -1, to: 0, insert: 'x' }],
      [{ from: 1.5, to: 2, insert: 'x' }],
      [
        { from: 0, to: 0, insert: 'x' },
        { from: 5, to: 9, insert: 'x' },
        { from: 8, to: 10, insert: 'x' },
      ],
    ]) {
      const out = mySource.edit(bad);
      expect(out.ok).toBe(false);
      expect(out.ok ? '' : out.error).not.toBe('');
    }
    expect(mySource.text()).toBe(now);
  });

  it('leaves the text a change does not alter in place, so a range elsewhere holds', async () => {
    const { mySource, theirSource } = await drawn();
    const from = TAG.indexOf('ferry runs');
    const range = theirSource.range(from, from + 'ferry runs'.length);
    // The whole tag handed back with one word different.
    const next = TAG.replace('hourly', 'daily').replace('The ferry', 'The old ferry');
    mySource.edit([{ from: 0, to: TAG.length, insert: TAG.replace('hourly', 'daily') }]);
    expect(range.text()).toBe('ferry runs');
    insertBefore(mySource, 'ferry runs', 'old ');
    expect(mySource.text()).toBe(next);
    expect(next.slice(range.from, range.to)).toBe(range.text());
    expect(range.text()).toBe('old ferry runs');
    insertBefore(theirSource, ' daily', ' late');
    expect(range.text()).toBe('old ferry runs late');
  });

  it('keeps what is typed at either end of a range inside it, an empty one too', async () => {
    const { mySource } = await drawn();
    const at = TAG.indexOf('hourly');
    const range = mySource.range(at, at + 6);
    const put = (from: number, insert: string) =>
      expect(mySource.edit([{ from, to: from, insert }], { typing: true })).toEqual({ ok: true });
    put(range.to, ' on');
    put(range.to, ' Sunday');
    put(range.from, 'near ');
    expect(range.text()).toBe('near hourly on Sunday');

    const empty = mySource.range(range.from, range.from);
    expect(empty.text()).toBe('');
    for (const ch of 'red') put(empty.to, ch);
    expect(empty.text()).toBe('red');
    expect(mySource.edit([{ from: empty.from, to: empty.to, insert: '' }])).toEqual({ ok: true });
    put(empty.from, 'blue');
    expect(empty.text()).toBe('blue');
  });

  it('changes several places of a long nested source at once, and keeps the rest', async () => {
    const { mine, theirSource, mySource } = await drawn(docOf(TOUR), TOUR);
    expect(mySource.text()).toBe(TOUR);
    const swaps = [
      ['[2]', '[3]'],
      ['[2.5]', '[3.5]'],
      ['"2": {"over"', '"3": {"over"'],
      ['"2.5": {"under"', '"3.5": {"under"'],
      ['"over": 75', '"over": 60'],
    ] as const;
    const changes = swaps.map(([was, insert]) => {
      const from = TOUR.indexOf(was);
      return { from, to: from + was.length, insert };
    });
    const list = theirSource.range(TOUR.indexOf('- a list'), TOUR.indexOf('{braces}') + 8);
    expect(mySource.edit(changes)).toEqual({ ok: true });
    const next = swaps.reduce((t, [was, insert]) => t.replace(was, insert), TOUR);
    expect(theirSource.text()).toBe(next);
    expect(list.text()).toBe('- a list item\n- another with {braces}');
    expect(md(mine)).toContain(next);
    mySource.undo();
    expect(theirSource.text()).toBe(TOUR);
  });

  it('says whether the page’s changes reached the server', async () => {
    const { mine, mySource } = await drawn();
    let saved = true;
    setDocSaved(mine, () => saved);
    expect(mySource.saved()).toBe(true);
    saved = false;
    expect(mySource.saved()).toBe(false);
  });
});

describe('which characters a change writes', () => {
  it('drops what is the same at both ends, and a change that alters nothing', () => {
    expect(planChanges('the ferry runs', [{ from: 0, to: 14, insert: 'the boat runs' }])).toEqual([
      { from: 4, to: 9, insert: 'boat' },
    ]);
    expect(planChanges('ferry', [{ from: 0, to: 5, insert: 'ferry' }])).toEqual([]);
  });

  it('never cuts a two-part character', () => {
    expect(planChanges('a😀b', [{ from: 0, to: 4, insert: 'a😁b' }])).toEqual([
      { from: 1, to: 3, insert: '😁' },
    ]);
    expect(planChanges('😀', [{ from: 1, to: 2, insert: '' }])).toHaveProperty('error');
  });
});

describe('undo', () => {
  it('takes back this page’s changes one edit at a time, and never a peer’s', async () => {
    const { mySource, theirSource } = await drawn();
    insertBefore(mySource, 'ferry runs', 'old ');
    insertBefore(theirSource, 'hourly', 'Bob ');
    insertBefore(mySource, 'ferry runs', 'red ');
    expect(mySource.text()).toContain('The old red ferry runs Bob hourly');
    mySource.undo();
    expect(mySource.text()).toContain('The old ferry runs Bob hourly');
    mySource.undo();
    expect(mySource.text()).toContain('The ferry runs Bob hourly');
    mySource.undo();
    expect(mySource.text()).toContain('The ferry runs Bob hourly');
    expect(theirSource.text()).toBe(mySource.text());
    mySource.redo();
    mySource.redo();
    expect(theirSource.text()).toContain('The old red ferry runs Bob hourly');
  });

  it('takes a run of typing as one step, apart from every other edit', async () => {
    const { mySource } = await drawn();
    const type = (words: string) => {
      for (const ch of words) {
        const at = mySource.text().indexOf('hourly');
        mySource.edit([{ from: at, to: at, insert: ch }], { typing: true });
      }
    };
    type('one ');
    insertBefore(mySource, 'ferry runs', 'old ');
    type('two ');
    mySource.undo();
    expect(mySource.text()).toContain('old ferry runs one hourly');
    type('six ');
    mySource.undo();
    expect(mySource.text()).toContain('old ferry runs one hourly');
    mySource.undo();
    expect(mySource.text()).toContain('The ferry runs one hourly');
    mySource.undo();
    expect(mySource.text()).toBe(TAG);
  });

  it('has told every listener the new text, ranges included, before it returns', async () => {
    const { mySource } = await drawn();
    const at = TAG.indexOf('hourly');
    const range = mySource.range(at, at + 6);
    const heard: string[] = [];
    mySource.on((text) => heard.push(`${range.text()}|${text.slice(range.from, range.to)}`));
    replace(mySource, 'hourly', 'daily');
    expect(heard).toEqual(['daily|daily']);
    mySource.undo();
    expect(heard.slice(1)).toEqual(['hourly|hourly']);
    mySource.redo();
    expect(heard.slice(2)).toEqual(['daily|daily']);
  });

  it('and the doc editor’s undo do not touch each other’s changes', async () => {
    const { mine, a, mySource } = await drawn();
    const { view } = a.editor;
    view.dispatch(view.state.tr.insertText('Typed ', 1));
    insertBefore(mySource, 'hourly', 'Alice ');
    expect(md(mine)).toContain('# Typed Riverbend');
    a.editor.commands.undo();
    expect(md(mine)).toContain('# Riverbend');
    expect(mySource.text()).toContain('Alice hourly');
    a.editor.commands.undo();
    expect(mySource.text()).toContain('Alice hourly');
    a.editor.commands.redo();
    mySource.undo();
    expect(mySource.text()).toBe(TAG);
    expect(md(mine)).toContain('# Typed Riverbend');
  });

  it('still takes back an edit made before a rebuild replaced the drawing', async () => {
    const { mine, mySource } = await drawn();
    insertBefore(mySource, 'hourly', 'Alice ');
    file(mine, mySource.text(), 'b');
    await settle(() => on('mine').length === 2);
    const next = sourceOf('mine');
    expect(next).not.toBe(mySource);
    next.undo();
    expect(next.text()).toBe(TAG);
    // The replaced drawing's own source is finished with.
    expect(mySource.canWrite).toBe(false);
    expect(insertBefore(mySource, 'hourly', 'x').ok).toBe(false);
  });
});

describe('two tags with the same source', () => {
  const TWICE = docOf(TAG, 'Saltmarsh notes.', TAG);
  const tags = (ydoc: Y.Doc) => md(ydoc).match(/<Story.*<\/Story>/g);
  const byPlace = (name: string) =>
    on(name)
      .filter((m) => m.host.isConnected)
      .sort((x, y) =>
        x.host.compareDocumentPosition(y.host) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1,
      );

  it('each write their own', async () => {
    const { mine } = await drawn(TWICE);
    await settle(() => on('mine').length === 2);
    const [first, second] = byPlace('mine');
    insertBefore(second?.source as ComponentSource, 'hourly', 'Bob ');
    expect(tags(mine)).toEqual([TAG, TAG.replace('hourly', 'Bob hourly')]);
    insertBefore(first?.source as ComponentSource, 'hourly', 'Alice ');
    expect(tags(mine)).toEqual([
      TAG.replace('hourly', 'Alice hourly'),
      TAG.replace('hourly', 'Bob hourly'),
    ]);
  });

  it.each([
    ['', false],
    [', though a cleanup throws', true],
  ])('whose words are swapped in place each still write their own%s', async (_name, throws) => {
    if (throws) {
      hooks.onMount = () => () => {
        throw new Error('cleanup');
      };
    }
    const OTHER = TAG.replace('hourly', 'on Sunday');
    const { mine } = await drawn(docOf(TAG, OTHER));
    file(mine, OTHER, 'b');
    await settle(() => on('mine').length === 2);
    for (const m of byPlace('mine')) m.source?.text();
    const [first, second] = prose
      .getProseFragment(mine)
      .toArray()
      .slice(-2)
      .map((el) => (el as Y.XmlElement).get(0) as Y.XmlText);
    mine.transact(() => {
      for (const [text, words] of [
        [first, OTHER],
        [second, TAG],
      ] as const) {
        text?.delete(0, text.length);
        text?.insert(0, words);
      }
    });
    await drain();
    expect(tags(mine)).toEqual([OTHER, TAG]);
    const now = byPlace('mine').map((m) =>
      on('mine')
        .filter((x) => x.host === m.host)
        .at(-1),
    );
    const [top, bottom] = [...new Set(now)];
    expect(top?.source?.text()).toBe(OTHER);
    expect(bottom?.source?.text()).toBe(TAG);
    insertBefore(bottom?.source as ComponentSource, 'hourly', 'Bob ');
    expect(tags(mine)).toEqual([OTHER, TAG.replace('hourly', 'Bob hourly')]);
  });

  for (const used of [true, false]) {
    it(`the one left writes its own when a peer deletes the other, its source ${used ? 'read' : 'not yet read'}`, async () => {
      const { mine, b } = await drawn(TWICE);
      await settle(() => on('mine').length === 2);
      if (used) for (const m of byPlace('mine')) m.source?.text();
      deleteBlock(b, 0);
      await drain();
      expect(tags(mine)).toEqual([TAG]);
      const left = byPlace('mine').at(-1)?.source as ComponentSource;
      expect(insertBefore(left, 'hourly', 'Bob ')).toEqual({ ok: true });
      expect(tags(mine)).toEqual([TAG.replace('hourly', 'Bob hourly')]);
    });
  }
});

describe('a page that may only read', () => {
  it('reads the source and is refused every write', async () => {
    const ydoc = new Y.Doc();
    prose.getProseFragment(ydoc).push(prose.parseMarkdownBlocks(DOC, { mdx: true }));
    file(ydoc, TAG, 'a');
    const h = page(ydoc, 'reader', false);
    await settle(() => on('reader').length === 1);
    const source = sourceOf('reader');
    const taps: boolean[] = [];
    source.onEdit((on) => taps.push(on));
    expect(source.text()).toBe(TAG);
    expect(source.canWrite).toBe(false);
    const out = insertBefore(source, 'hourly', 'x');
    expect(out.ok ? '' : out.error).toContain('only read');
    source.undo();
    source.redo();
    source.setEditing(true);
    h.editor.view.dom.querySelector<HTMLElement>('.mdx-block.has-component .mdx-edit')?.click();
    expect(taps).toEqual([]);
    expect(h.editor.view.dom.querySelector('.is-component-editing')).toBeNull();
    expect(md(ydoc)).toContain(TAG);
    // It still follows what others write.
    const heard: string[] = [];
    source.on((text) => heard.push(text));
    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(ydoc));
    const code = prose.getProseFragment(other).toArray().at(-1) as Y.XmlElement;
    (code.get(0) as Y.XmlText).insert(TAG.indexOf('hourly'), 'Bob ');
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(other), 'socket');
    expect(heard).toEqual([TAG.replace('hourly', 'Bob hourly')]);
  });
});
