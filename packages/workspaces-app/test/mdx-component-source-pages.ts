import { prose } from '@claude-workspaces/core';
import type {
  ComponentHostApi,
  ComponentSource,
} from '@claude-workspaces/core/mdx-component-runtime';
import { componentBuildsMap, componentInputs } from '@claude-workspaces/core/mdx-components';
import { afterEach, beforeEach, expect } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { type EditorHandle, createEditor } from '../src/editor.ts';
import { setComponentDoc, setComponentLoaderForTest } from '../src/mdx-component.ts';
import { createRichText } from '../src/rich-text/rich-text.ts';

/**
 * Pages for the tests of a component's `source`: the real editor over its
 * own Y.Doc, two of them joined by a link a test can cut, so both can write
 * before either hears of the other. The component bundle is swapped for one
 * that keeps the source each mount is handed.
 */

const IMPORT = "import Story from './components/story.tsx'";
export const TAG = '<Story id="ferry">The ferry runs hourly.</Story>';
/** A long source with tags, comments and lists inside it. The `<` and the
 *  braces in its words would not build; these pages load a stand-in. */
export const TOUR = `<Story map="demo">

<StoryStep state={{"view": "all"}}>

{/* show 4c1e09
1. Show the whole town
*/}

**Welcome to Harborlight**

This is the *first* box. It has **bold**, a [link](https://example.com) and 3 < 5.

It also has a second paragraph.

</StoryStep>
<StoryStep state={{"view": "north", "over": 75}} states={{"2": {"over": null, "under": 50}, "2.5": {"under": 20}}}>

{/* show a03b7f draft
1. Zoom to the north side
2. Highlight the **quiet** streets
*/}

**The North Side**

[1] Here is the first box.  [2] The second box starts in the same paragraph.

[2.5] This one arrives halfway.

- a list item
- another with {braces}

[3, 5s] This one arrives after five seconds.

[4*] And this one clears the others on a phone.

</StoryStep>
</Story>`;
export const docOf = (...blocks: string[]) =>
  `# Riverbend\n\n${[IMPORT, ...blocks].join('\n\n')}\n`;
export const DOC = docOf('Harborlight notes.', TAG);
const HASH = (c: string) => c.repeat(32);

export interface Mounted {
  page: string;
  hash: string;
  host: HTMLElement;
  source: ComponentSource | undefined;
}

/** Undone after each test, last first. */
export const open: Array<() => void> = [];
let mounts: Mounted[] = [];
const idle = (): undefined => undefined;
export const hooks: {
  /** What a component does as it mounts, when a test needs it to do something. */
  onMount: (m: Mounted) => (() => void) | undefined;
  /** Holds a bundle's load until the test lets it go. */
  gate: Promise<void> | null;
} = { onMount: idle, gate: null };

/** Reset the pages around each test of the file that calls it. */
export function useSourcePages(): void {
  beforeEach(() => {
    history.replaceState(null, '', '/workspaces/w-harbor/docs/d-ferry');
    mounts = [];
    hooks.onMount = idle;
    hooks.gate = null;
    setComponentLoaderForTest(async (url) => {
      await hooks.gate;
      const hash = /([a-f0-9]{32})\.js$/.exec(url)?.[1] ?? '?';
      return {
        default: (host: HTMLElement, api: ComponentHostApi) => {
          const m = {
            page: host.closest<HTMLElement>('[data-page]')?.dataset.page ?? '?',
            hash: hash[0] ?? '?',
            host,
            source: api.source?.(),
          };
          mounts.push(m);
          host.textContent = `story ${m.hash}`;
          return hooks.onMount(m);
        },
      };
    });
  });

  afterEach(() => {
    for (const f of open.splice(0).reverse()) f();
    document.body.innerHTML = '';
    setComponentLoaderForTest(null);
  });
}

export function page(ydoc: Y.Doc, name: string, canWrite = true): EditorHandle {
  setComponentDoc(ydoc, true, canWrite, createRichText);
  const parent = document.createElement('div');
  parent.id = 'editor';
  parent.dataset.page = name;
  document.body.appendChild(parent);
  const awareness = new Awareness(ydoc);
  const handle = createEditor({ parent, ydoc, awareness, editable: canWrite });
  open.push(() => handle.destroy());
  return handle;
}

/** Two pages on one doc. `cut` stops the link; `join` sends what waited. */
export function twoPages(md = DOC) {
  const mine = new Y.Doc();
  prose.getProseFragment(mine).push(prose.parseMarkdownBlocks(md, { mdx: true }));
  const theirs = new Y.Doc();
  Y.applyUpdate(theirs, Y.encodeStateAsUpdate(mine));
  let waiting: Array<() => void> | null = null;
  const wire = (from: Y.Doc, to: Y.Doc) =>
    from.on('update', (u: Uint8Array, o: unknown) => {
      if (o === 'peer') return;
      const send = () => Y.applyUpdate(to, u, 'peer');
      if (waiting) waiting.push(send);
      else send();
    });
  wire(mine, theirs);
  wire(theirs, mine);
  return {
    mine,
    theirs,
    a: page(mine, 'mine'),
    b: page(theirs, 'theirs'),
    cut: () => {
      waiting = [];
    },
    join: () => {
      const sends = waiting ?? [];
      waiting = null;
      for (const send of sends) send();
    },
  };
}

export const md = (ydoc: Y.Doc) => prose.serializeFragmentToMarkdown(prose.getProseFragment(ydoc));
export const settle = async (until: () => boolean) => {
  for (let i = 0; i < 100 && !until(); i++) await new Promise((r) => setTimeout(r, 5));
};
/** Let every queued microtask and loader promise run out. */
export const drain = () => new Promise((r) => setTimeout(r, 20));

/** File the build of `tag`, as the server does once it is built. */
export function file(ydoc: Y.Doc, tag: string, hash: string): void {
  const key = componentInputs([IMPORT, tag])[0]?.key ?? '';
  componentBuildsMap(ydoc).set(key, { hash: HASH(hash), at: Date.now() });
}

export const on = (name: string) => mounts.filter((m) => m.page === name);
/** The source the page's component holds now. */
export function sourceOf(name: string): ComponentSource {
  const s = on(name).at(-1)?.source;
  if (!s) throw new Error(`no source on ${name}`);
  return s;
}

export async function drawn(md?: string, tag = TAG) {
  const pages = twoPages(md);
  file(pages.mine, tag, 'a');
  await settle(() => on('mine').length > 0 && on('theirs').length > 0);
  return { ...pages, mySource: sourceOf('mine'), theirSource: sourceOf('theirs') };
}

/** Replace `words` with `insert`, as a component that found them would. */
export function replace(source: ComponentSource, words: string, insert: string) {
  const from = source.text().indexOf(words);
  expect(from).toBeGreaterThanOrEqual(0);
  return source.edit([{ from, to: from + words.length, insert }]);
}
/** Insert `words` before `mark`. */
export function insertBefore(source: ComponentSource, mark: string, words: string) {
  const at = source.text().indexOf(mark);
  expect(at).toBeGreaterThanOrEqual(0);
  return source.edit([{ from: at, to: at, insert: words }]);
}

/** Delete the page's `n`th component block whole, as a person would. */
export function deleteBlock(h: EditorHandle, n: number): void {
  const at: Array<[number, number]> = [];
  h.editor.state.doc.descendants((node, pos) => {
    if (node.textContent.startsWith('<Story')) at.push([pos, pos + node.nodeSize]);
    return node.type.name !== 'codeBlock';
  });
  const [from, to] = at[n] ?? [0, 0];
  h.editor.view.dispatch(h.editor.state.tr.delete(from, to));
}
