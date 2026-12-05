import { type Comment, type Thread, type User, createThread, prose } from '@claude-workspaces/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { placeInOrder } from '../src/doc/card-reuse.ts';
import { createEditor } from '../src/editor.ts';
import * as realChunk from '../src/md-composer-chunk.ts';
import {
  composerSelection,
  destroyLiveComposers,
  focusMarkdownComposer,
  isComposerFocused,
  setComposerEditorLoader,
} from '../src/md-composer.ts';
import { MountScope } from '../src/mount-scope.ts';
import { mountMarkupMargin } from '../src/redline/markup-margin.ts';
import { mountReviewChrome } from '../src/review-chrome.ts';
import { ThreadPanel } from '../src/threads.ts';

/** The balloon column is built only while it shows (above 1100px). */
function setViewportWidth(w: number): void {
  (
    window as unknown as { happyDOM: { setInnerWidth: (w: number) => void } }
  ).happyDOM.setInnerWidth(w);
}
beforeEach(() => setViewportWidth(1440));
afterEach(() => setViewportWidth(1024));

/**
 * A reply on one thread redraws that thread's card and no other.
 *
 * Reported by Bryan (2026-12-04): typing lags everywhere while agents work.
 * Measured on staging with three agents posting a few times a second: on a
 * doc with 40 threads, every reply rebuilt all 40 cards in the comment drawer
 * and all 40 balloons in the margin, and each rebuilt card mounted a new
 * reply editor — 172 editor mounts a second. The doc page's main thread was
 * busy 14s of every 20s and a typed letter took up to 1.6s to show.
 */

const alice: User = { id: 'u1', name: 'Alice', kind: 'known', color: '#2e7dd7' };
const bob: User = { id: 'u2', name: 'Bob', kind: 'known', color: '#e36f1e' };

/** Every reply editor mounted while a case runs. */
let mounts = 0;
const cleanups: Array<() => void> = [];
beforeEach(() => {
  history.replaceState(null, '', '/workspaces/w-1/docs/d1');
  mounts = 0;
  setComposerEditorLoader(() => ({
    ...realChunk,
    createComposerEditor: (opts) => {
      mounts++;
      return realChunk.createComposerEditor(opts);
    },
  }));
});
afterEach(() => {
  for (const f of cleanups.splice(0).reverse()) f();
  destroyLiveComposers();
  setComposerEditorLoader(null);
  document.body.innerHTML = '';
});

const card = (root: ParentNode, id: string): HTMLElement | null =>
  root.querySelector<HTMLElement>(`.thread[data-thread-id="${id}"]`);

/** The same node for every thread but `changed`, and one mount for it. */
function expectOnlyRebuilt(
  root: ParentNode,
  before: Map<string, HTMLElement | null>,
  changed: string,
  mountsBefore: number,
): void {
  for (const [id, el] of before) {
    if (id === changed) expect(card(root, id), `${id} was not redrawn`).not.toBe(el);
    else expect(card(root, id), `${id} was rebuilt for a reply on ${changed}`).toBe(el);
  }
  expect(mounts - mountsBefore).toBe(1);
}

let seq = 1_700_000_000_000;
function comment(author: User, text: string): Comment {
  seq += 1000;
  return { id: `c${seq}`, author, text, ts: seq };
}

function thread(id: string): Thread {
  const c = comment(bob, `opening ${id}`);
  return {
    id,
    status: 'open',
    anchor: {
      kind: 'text-range',
      startRel: new Uint8Array(),
      endRel: new Uint8Array(),
      snippet: { text: `the snippet for ${id}` },
    } as Thread['anchor'],
    createdBy: bob,
    commentCount: 1,
    lastActivity: c.ts,
    comments: [c],
  };
}

function withReply(t: Thread): Thread {
  const c = comment(bob, 'Riverbend checked.');
  return {
    ...t,
    comments: [...t.comments, c],
    commentCount: t.commentCount + 1,
    lastActivity: c.ts,
  };
}

describe('the comment drawer', () => {
  it('rebuilds only the card of the thread that got a reply', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const panel = new ThreadPanel({
      container,
      currentUser: alice,
      onThreadClick: () => {},
      onReply: () => {},
      onResolve: () => {},
      onReopen: () => {},
      onReanchor: () => {},
    });
    const threads = ['t1', 't2', 't3', 't4'].map(thread);
    panel.setThreads(threads);
    expect(mounts, 'no reply editors mounted — the count proves nothing').toBe(4);
    const before = new Map(threads.map((t) => [t.id, card(container, t.id)]));
    const mountsBefore = mounts;

    panel.setThreads(threads.map((t) => (t.id === 't2' ? withReply(t) : t)));
    expectOnlyRebuilt(container, before, 't2', mountsBefore);
  });
  it('keeps the box the reader is typing in when another thread gets a reply', () => {
    // The drawer is the only reply surface at 430px, so this is a phone
    // reader typing in an open, newly seen thread while an agent replies on
    // another one.
    const container = document.createElement('div');
    document.body.appendChild(container);
    const fresh = new Set(['t1']);
    const panel = new ThreadPanel({
      container,
      currentUser: alice,
      onThreadClick: () => {},
      onReply: () => {},
      onResolve: () => {},
      onReopen: () => {},
      onReanchor: () => {},
      isNew: (t) => fresh.has(t.id),
    });
    const threads = ['t1', 't2', 't3'].map(thread);
    panel.setThreads(threads);
    // Opening the card folds it in place, and reading it clears its dot in
    // place: neither renders the list.
    panel.setActive('t1');
    fresh.delete('t1');
    const box = card(container, 't1')?.querySelector('textarea') as HTMLTextAreaElement;
    focusMarkdownComposer(box, { from: 1, to: 1 });
    const typingIn = document.activeElement;
    expect(isComposerFocused(box), 'focus never landed — the rest is vacuous').toBe(true);
    const caret = composerSelection(box);
    const before = new Map(threads.map((t) => [t.id, card(container, t.id)]));
    const mountsBefore = mounts;

    panel.setThreads(threads.map((t) => (t.id === 't2' ? withReply(t) : t)));
    expectOnlyRebuilt(container, before, 't2', mountsBefore);
    expect(card(container, 't1')?.querySelector('textarea'), 'the reply box was replaced').toBe(
      box,
    );
    expect(document.activeElement, 'focus moved out of the editor').toBe(typingIn);
    expect(composerSelection(box)).toEqual(caret);
  });
});

describe('the balloon margin', () => {
  it('rebuilds only the balloon of the thread that got a reply', async () => {
    // The chrome's own DOM contract (the shell answer-field-keep.test.ts mounts).
    document.body.innerHTML = `
      <div id="shell">
        <aside id="set-pane"></aside>
        <main id="editor-pane"><div id="editor"></div></main>
        <aside id="threads-pane">
          <div class="threads-tabs">
            <button class="tab active" data-tab="open">Open</button>
            <button class="tab" data-tab="resolved">Resolved</button>
          </div>
          <button id="toggle-threads">☰</button>
          <span id="threads-count"></span>
          <button id="close-threads">×</button>
          <ol id="threads-list"></ol>
        </aside>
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
    const parent = document.getElementById('editor') as HTMLElement;
    const ydoc = new Y.Doc();
    prose
      .getProseFragment(ydoc)
      .push(prose.parseMarkdownBlocks('Harborlight keeps the Saltmarsh ledger for Riverbend.\n'));
    const editor = createEditor({ parent, ydoc, awareness: new Awareness(ydoc) });
    const scope = new MountScope();
    const chrome = mountReviewChrome({
      docId: 'd1',
      user: alice,
      ydoc,
      surface: editor,
      whenSynced: (cb) => cb(),
      canWrite: true,
      scope,
      selectHint: '',
      reanchorHint: '',
      getSelection: () => editor.getSelectionRel(),
    });
    cleanups.push(() => {
      scope.dispose();
      editor.destroy();
    });
    const ids = ['t1', 't2', 't3'];
    ids.forEach((id, i) => {
      editor.editor.commands.setTextSelection({ from: 1 + i * 12, to: 10 + i * 12 });
      const sel = editor.getSelectionRel();
      if (!sel) throw new Error('selection did not resolve');
      createThread(ydoc, {
        threadId: id,
        anchor: {
          kind: 'text-range',
          startRel: sel.start,
          endRel: sel.end,
          snippet: { text: sel.snippet },
        },
        createdBy: bob,
        firstComment: { id: `${id}-c1`, text: `opening ${id}` },
      });
    });
    const margin = mountMarkupMargin({
      editorEl: parent,
      view: editor.editor.view,
      getDeletions: () => [],
      threads: () => chrome.collectThreads(),
      chrome,
      scope,
    });
    const column = margin.marginEl;
    // The threads observer redraws once per frame: wait for that frame.
    await vi.waitFor(() => {
      margin.relayout();
      expect(
        ids.every((id) => card(column, id) !== null),
        'no balloons drawn',
      ).toBe(true);
    });
    const before = new Map(ids.map((id) => [id, card(column, id)]));
    const mountsBefore = mounts;

    const comments = (ydoc.getMap('threads').get('t2') as Y.Map<unknown>).get(
      'comments',
    ) as Y.Array<Y.Map<unknown>>;
    const reply = new Y.Map<unknown>();
    reply.set('id', 'bg-1');
    reply.set('author', bob);
    reply.set('text', 'Riverbend checked.');
    reply.set('ts', Date.now());
    comments.push([reply]);
    const t2Before = before.get('t2');
    await vi.waitFor(() => {
      margin.relayout();
      expect(card(column, 't2'), 't2 was not redrawn').not.toBe(t2Before);
    });

    // Three surfaces draw a copy of each card — the drawer, the margin and
    // the inline card below 1100px — so a reply on t2 may cost t2's three
    // editors and no more. Before the fix it cost seven: every drawer card
    // and every balloon, plus t2's inline card, which was already kept.
    for (const [id, el] of before) {
      if (id === 't2') expect(card(column, id), 't2 was not redrawn').not.toBe(el);
      else expect(card(column, id), `${id} was rebuilt for a reply on t2`).toBe(el);
    }
    expect(mounts - mountsBefore).toBeLessThanOrEqual(3);
  });
});

describe('placing cards in order', () => {
  it('inserts new cards around a kept one without taking it out of the page', () => {
    const parent = document.createElement('div');
    document.body.appendChild(parent);
    const kept = document.createElement('div');
    parent.appendChild(kept);
    const removed: Node[] = [];
    const watch = new MutationObserver((records) => {
      for (const r of records) removed.push(...Array.from(r.removedNodes));
    });
    watch.observe(parent, { childList: true });
    const a = document.createElement('p');
    const b = document.createElement('p');

    placeInOrder(parent, [a, kept, b], new Set([kept]));
    watch.takeRecords().forEach((r) => removed.push(...Array.from(r.removedNodes)));
    watch.disconnect();

    expect(Array.from(parent.children)).toEqual([a, kept, b]);
    expect(removed).not.toContain(kept);
  });
});
