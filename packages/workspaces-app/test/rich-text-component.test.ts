import type { ComponentSource } from '@claude-workspaces/core/mdx-component-runtime';
import type { Editor } from '@tiptap/core';
import { describe, expect, it } from 'vitest';
import {
  docOf,
  drain,
  drawn,
  file,
  hooks,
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
});
