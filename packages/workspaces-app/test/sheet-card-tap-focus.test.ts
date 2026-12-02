import { createThread, prose } from '@claude-workspaces/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { type EditorHandle, createEditor } from '../src/editor.ts';
import { MountScope } from '../src/mount-scope.ts';
import { createLiveRedlineEditor } from '../src/redline/live-redline-editor.ts';
import { mountReviewChrome } from '../src/review-chrome.ts';
import type { ReviewSurface } from '../src/review-surface.ts';

/**
 * A comment tapped in the phone's comment sheet takes the keyboard to its
 * reply box, not to the document behind the sheet.
 *
 * Measured on an Android phone (Chrome 150, 384x726 CSS): a tap on a card in
 * the sheet ran the drawer's engage path, which scrolled the doc to the
 * comment and FOCUSED it there. The keyboard rose for a document the sheet
 * covers, and the reader's reply went into the doc, one paragraph behind the
 * sheet, while the reply box they were looking at stayed empty. Headless DOM
 * has no keyboard, so these assert what decides it: where focus is after the
 * tap, and where the next keystroke lands.
 *
 * All fixtures synthetic: Riverbend and Harborlight are place names.
 */

const BODY = 'Alice signs off the Riverbend berth once the Harborlight survey is back.';
const ANCHOR = 'berth';

function setViewportWidth(w: number): void {
  (
    window as unknown as { happyDOM: { setInnerWidth: (w: number) => void } }
  ).happyDOM.setInnerWidth(w);
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const f of cleanups.splice(0).reverse()) f();
  document.body.innerHTML = '';
  setViewportWidth(1024);
  vi.unstubAllGlobals();
});

function mountChromeDom(): void {
  document.body.innerHTML = `
    <div id="shell">
      <main id="editor-pane"><div id="editor"></div></main>
      <aside id="threads-pane">
        <div class="threads-tabs">
          <button class="tab active" data-tab="open">Open</button>
          <button class="tab" data-tab="resolved">Resolved</button>
        </div>
        <ol id="threads-list"></ol>
      </aside>
      <button id="toggle-threads">☰</button>
      <span id="threads-count"></span>
      <button id="close-threads">×</button>
      <div id="threads-scrim"></div>
      <div id="doc-title"></div>
      <div id="composer" class="hidden">
        <div id="composer-avatar"></div>
        <div id="composer-quote"></div>
        <textarea id="composer-text"></textarea>
        <button id="composer-submit">Post</button>
      </div>
      <div id="composer-scrim" class="hidden"></div>
      <div id="thread-view" class="hidden">
        <button id="thread-view-close">×</button>
        <div id="thread-view-body"></div>
        <textarea id="thread-view-reply-text"></textarea>
        <button id="thread-view-reply-submit">Reply</button>
      </div>
      <div id="toast" class="hidden"></div>
    </div>`;
}

function posOf(editor: EditorHandle, phrase: string): number {
  let at = -1;
  editor.editor.state.doc.descendants((node, pos) => {
    if (at >= 0) return false;
    const i = node.isText ? (node.text ?? '').indexOf(phrase) : -1;
    if (i >= 0) at = pos + i;
    return at < 0;
  });
  if (at < 0) throw new Error(`"${phrase}" is not in the doc`);
  return at;
}

/** The two surfaces the doc's review chrome is mounted over: a doc page's
 *  editor, and a markdown file in a live diff review, which wraps it. */
type Build = (parent: HTMLElement, ydoc: Y.Doc) => { surface: ReviewSurface; editor: EditorHandle };
const SURFACES: Array<[string, Build]> = [
  [
    'a doc page',
    (parent, ydoc) => {
      const editor = createEditor({ parent, ydoc, awareness: new Awareness(ydoc), editable: true });
      return { surface: editor, editor };
    },
  ],
  [
    'a markdown file in a live diff review',
    (parent, ydoc) => {
      const surface = createLiveRedlineEditor({
        parent,
        ydoc,
        awareness: new Awareness(ydoc),
        baseText: BODY,
        debounceMs: 0,
      });
      return { surface, editor: surface.handle };
    },
  ],
];

/** A doc the reader can edit, one comment on it, and the sheet open at `width`. */
function mount(width: number, build: Build) {
  vi.stubGlobal('fetch', () => Promise.resolve(new Response('{}', { status: 200 })));
  setViewportWidth(width);
  mountChromeDom();
  const ydoc = new Y.Doc();
  prose.getProseFragment(ydoc).push(prose.parseMarkdownBlocks(BODY));
  const editorMount = document.getElementById('editor') as HTMLElement;
  const { surface, editor } = build(editorMount, ydoc);
  cleanups.push(() => surface.destroy());
  const from = posOf(editor, ANCHOR);
  editor.editor.commands.setTextSelection({ from, to: from + ANCHOR.length });
  const sel = editor.getSelectionRel();
  if (!sel) throw new Error('the anchor did not resolve');
  editor.editor.commands.setTextSelection(1);
  createThread(ydoc, {
    threadId: 't1',
    anchor: { kind: 'text-range', startRel: sel.start, endRel: sel.end, snippet: { text: ANCHOR } },
    createdBy: { id: 'u2', name: 'Bob', kind: 'known', color: '#c0392b' },
    firstComment: { id: 'c1', text: 'Who signs off the berth?' },
  });
  const scope = new MountScope();
  cleanups.push(() => scope.dispose());
  const chrome = mountReviewChrome({
    docId: 'd1',
    user: { id: 'u', name: 'Alice', kind: 'known', color: '#000' },
    ydoc,
    surface,
    whenSynced: (cb) => cb(),
    canWrite: true,
    selectHint: '',
    reanchorHint: '',
    getSelection: () => editor.getSelectionRel(),
    scope,
  });
  cleanups.push(() => chrome.destroy());
  chrome.redrawThreads();
  (document.getElementById('toggle-threads') as HTMLElement).click();
  const list = document.getElementById('threads-list') as HTMLElement;
  const card = list.querySelector<HTMLElement>('.thread[data-thread-id="t1"]');
  if (!card) throw new Error('the sheet rendered no card');
  const editorDom = editorMount.querySelector('.ProseMirror') as HTMLElement;
  // Every time the doc takes focus, even for a frame: on a phone each one is
  // the keyboard rising for the doc and its focus scroll moving the page.
  let docFocus = 0;
  editorDom.addEventListener('focusin', () => docFocus++);
  return { editor, card, editorDom, docFocus: () => docFocus };
}

/** A tap on the card's words, the folding target a finger lands on, and the
 *  frame after it: the editor's `focus` command lands in the next animation
 *  frame, not in the tap. */
async function tapCard(card: HTMLElement): Promise<void> {
  const words = card.querySelector('.thread-head') ?? card;
  words.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
}

describe.each(SURFACES)('a comment tapped in the phone comment sheet on %s', (_name, build) => {
  it('opens the card with its reply box focused, and leaves the document unfocused', async () => {
    const { card, editorDom, docFocus } = mount(430, build);
    await tapCard(card);
    // The reply box is a markdown editor over a hidden textarea; either one
    // holding the caret is the box.
    const reply = card.querySelector('.thread-reply');
    expect(reply).not.toBeNull();
    expect(editorDom.contains(document.activeElement)).toBe(false);
    expect(docFocus()).toBe(0);
    expect(reply?.contains(document.activeElement)).toBe(true);
  });

  it('types nothing into the document behind the sheet', async () => {
    const { editor, card } = mount(430, build);
    await tapCard(card);
    // What a keystroke does: the editor takes it only if it holds focus.
    if (editor.editor.view.hasFocus()) editor.editor.commands.insertContent('Zq');
    expect(editor.editor.getText()).toBe(BODY);
  });

  // The control: beside the doc, a drawer card still takes the reader to the
  // comment's words with the caret there, as it always has. If this ever reads
  // like the two above, the harness has stopped focusing anything.
  it('still focuses the document at the comment when the drawer sits beside it', async () => {
    const { card, editorDom } = mount(1180, build);
    await tapCard(card);
    expect(editorDom.contains(document.activeElement)).toBe(true);
  });
});
