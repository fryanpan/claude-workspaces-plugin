import type { ComponentSource } from '@claude-workspaces/core/mdx-component-runtime';
import type { Editor } from '@tiptap/core';
import { afterEach, describe, expect, it } from 'vitest';
import {
  docOf,
  drain,
  drawn,
  file,
  hooks,
  insertBefore,
  on,
  useSourcePages,
} from './mdx-component-source-pages.ts';
import { endOf, press, shown, type } from './rich-text-harness.ts';

/**
 * `source.richText` as a component is handed it: the doc's editor over the
 * tag's real text in the synced doc, on two pages.
 */

useSourcePages();

const TAG = '<Story id="ferry">\nThe ferry runs hourly.\n\nRiverbend is _quiet_.\n</Story>';

/** Open the editor on the words between the tags on page `name`. */
function open(source: ComponentSource, name: string): Editor {
  const host = on(name).at(-1)?.host as HTMLElement;
  const text = source.text();
  source.setEditing(true);
  source.richText?.(host, source.range(text.indexOf('>') + 1, text.lastIndexOf('<')));
  const dom = host.querySelector('.ProseMirror') as (HTMLElement & { editor: Editor }) | null;
  if (!dom) throw new Error(`no editor on ${name}`);
  return dom.editor;
}

describe('the doc editor a component asks for', () => {
  it('edits the tag’s text for both pages, and undoes only its own', async () => {
    const { mySource, theirSource } = await drawn(docOf(TAG), TAG);
    const mine = open(mySource, 'mine');
    const theirs = open(theirSource, 'theirs');
    type(mine, ' Always', endOf(mine, 'hourly'));
    type(theirs, 'er', endOf(theirs, 'quiet'));
    const both = TAG.replace('hourly', 'hourly Always').replace('_quiet_', '_quieter_');
    expect([mySource.text(), theirSource.text()]).toEqual([both, both]);
    expect(shown(mine)).toEqual(shown(theirs));
    press(mine, 'Mod-z');
    expect(theirSource.text()).toBe(TAG.replace('_quiet_', '_quieter_'));
    expect(shown(theirs)[0]).toBe('The ferry runs hourly.');
  });

  it('merges what both typed in one paragraph before either heard of it', async () => {
    const { cut, join, mySource, theirSource } = await drawn(docOf(TAG), TAG);
    const mine = open(mySource, 'mine');
    const theirs = open(theirSource, 'theirs');
    cut();
    type(mine, 'Dear all: ', endOf(mine, 'The ferry') - 'The ferry'.length);
    type(theirs, ' or so', endOf(theirs, 'hourly'));
    join();
    const want = 'Dear all: The ferry runs hourly or so.';
    expect([shown(mine)[0], shown(theirs)[0]]).toEqual([want, want]);
    expect(mySource.text()).toBe(TAG.replace('The ferry runs hourly.', want));
  });

  it('is taken down with the drawing that asked for it', async () => {
    const { mine, mySource } = await drawn(docOf(TAG), TAG);
    const editor = open(mySource, 'mine');
    mySource.setEditing(false);
    hooks.onMount = () => undefined;
    file(mine, TAG, 'b');
    await drain();
    expect(on('mine')).toHaveLength(2);
    expect(editor.isDestroyed).toBe(true);
  });

  it('puts nothing on the page for a drawing that is gone', async () => {
    const { mine, mySource } = await drawn(docOf(TAG), TAG);
    const range = mySource.range(0, 0);
    file(mine, TAG, 'b');
    await drain();
    expect(on('mine')).toHaveLength(2);
    const host = document.body.appendChild(document.createElement('div'));
    const handle = mySource.richText?.(host, range);
    expect(host.childElementCount).toBe(0);
    handle?.destroy();
  });

  it('is taken down even when the component’s own cleanup throws', async () => {
    hooks.onMount = (m) =>
      m.page === 'mine' && m.hash === 'a'
        ? () => {
            throw new Error('cleanup');
          }
        : undefined;
    const { mine, mySource } = await drawn(docOf(TAG), TAG);
    const editor = open(mySource, 'mine');
    mySource.setEditing(false);
    file(mine, TAG, 'b');
    await drain();
    expect(editor.isDestroyed).toBe(true);
    expect(on('mine')).toHaveLength(2);
    expect(on('mine').at(-1)?.host.textContent).toBe('story b');
  });

  it('is taken down when the component throws after asking for it', async () => {
    const asked: string[] = [];
    hooks.onMount = (m) => {
      const { host, source, page } = m;
      source?.richText?.(host, source.range(TAG.indexOf('>') + 1, TAG.lastIndexOf('<')));
      if (host.querySelector('.ProseMirror')) asked.push(page);
      throw new Error('drawing');
    };
    await drawn(docOf(TAG), TAG);
    await drain();
    expect([...asked].sort()).toEqual(['mine', 'theirs']);
    for (const m of [...on('mine'), ...on('theirs')]) {
      expect(m.host.querySelector('.ProseMirror')).toBeNull();
    }
  });
});

describe('a caret while another person writes above it', () => {
  const words = (body: string) => `<Story id="ferry">\n${body}\n</Story>`;
  afterEach(() => {
    hooks.onMount = () => undefined;
  });

  /** Alice's caret goes `caret` letters into the last `block`; Bob puts `put`
   *  before the last `mark`; Alice types `!`. */
  async function typedAfter(body: string, block: string, caret: number, put: string, mark = block) {
    const { mySource, theirSource } = await drawn(docOf(words(body)), words(body));
    const mine = open(mySource, 'mine');
    open(theirSource, 'theirs');
    let at = -1;
    mine.state.doc.descendants((n, pos) => {
      if (n.isText && n.text?.startsWith(block)) at = pos;
    });
    mine.commands.setTextSelection(at + caret);
    const from = theirSource.text().lastIndexOf(mark);
    theirSource.edit([{ from, to: from, insert: put }]);
    type(mine, '!');
    expect(shown(mine)).toHaveLength(shown(open(theirSource, 'theirs')).length);
    return mySource.text();
  }

  it.each([
    ['at the start of its paragraph', 'One.\n\nAlice writes', 'Alice writes', 0, 'New\n\n'],
    ['among letters the new one shares', 'One.\n\nThe ferry', 'The ferry', 3, 'Then we go\n\n'],
    ['below a copy of its own words', 'One.\n\nThe ferry', 'The ferry', 5, 'The ferry\n\n'],
    ['at the start, below a copy', 'One.\n\nThe ferry', 'The ferry', 0, 'The ferry\n\n'],
    ['in one of two equal items', '- one\n- one', 'one', 2, '- one\n', '- one'],
    [
      'in a table cell',
      '| a | b |\n| --- | --- |\n| x | yes |',
      'yes',
      1,
      '| x | yes |\n',
      '| x |',
    ],
  ])('stays in its own words: %s', async (_name, body, block, caret, put, mark = block) => {
    const text = await typedAfter(body, block, caret, put, mark);
    const at = body.lastIndexOf(block);
    const top = body.lastIndexOf(mark);
    expect(text).toBe(
      words(`${body.slice(0, top)}${put}${body.slice(top, at + caret)}!${body.slice(at + caret)}`),
    );
  });

  it('keeps its place after a space the source does not hold yet', async () => {
    const tag = words('One.\n\nThe');
    const { mySource, theirSource } = await drawn(docOf(tag), tag);
    const mine = open(mySource, 'mine');
    type(mine, ' ', endOf(mine, 'The'));
    insertBefore(theirSource, 'The', 'The\n\n');
    type(mine, 'ferry');
    expect(mySource.text()).toBe(words('One.\n\nThe\n\nThe ferry'));
  });
});
