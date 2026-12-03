import { type Anchor, type User, createThread, holdComment } from '@claude-workspaces/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import type { DocAccessTracker } from '../src/doc-access.ts';
import { createHeldRelease, heldReleaseRow } from '../src/doc/held-release.ts';
import { type ComposerEditorModule, setComposerEditorLoader } from '../src/md-composer.ts';
import { MountScope } from '../src/mount-scope.ts';
import { type ChromeOpts, mountReviewChrome } from '../src/review-chrome.ts';
import type { ReviewSurface } from '../src/review-surface.ts';

/**
 * A commenter's held comments on a doc page (held-release.ts, thread-card.ts,
 * thread-projection.ts).
 *
 * A comment by a board member whose level is `comment` is written to the
 * doc's `heldThreads` root, not `threads`. Before this, every page read
 * `threads` alone, so the commenter's own words vanished from the page the
 * moment they posted them, and an editor had nothing to read or release.
 * Driven by mounting the doc chrome over a Y.Doc and holding comments in it.
 */

const alice: User = { id: 'u1', name: 'Alice', kind: 'known', color: '#2e7dd7' };
const bob: User = { id: 'u2', name: 'Bob', kind: 'known', color: '#e36f1e' };
const LABEL = 'Waiting for an editor';

const anchor = (): Anchor =>
  ({
    kind: 'text-range',
    startRel: new Uint8Array([1]),
    endRel: new Uint8Array([2]),
    snippet: { text: 'the anchored words' },
  }) as Anchor;

const cleanups: Array<() => void> = [];
beforeEach(() => {
  history.replaceState(null, '', '/workspaces/w-harbor/docs/d1');
  setComposerEditorLoader(() => new Promise<ComposerEditorModule>(() => {}));
});
afterEach(() => {
  for (const f of cleanups.splice(0).reverse()) f();
  setComposerEditorLoader(null);
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

function chromeDom(): void {
  document.body.innerHTML = `
    <div id="shell">
      <main id="main">
        <section id="editor-pane"><div id="editor"></div></section>
        <aside id="threads-pane">
          <div class="threads-tabs"><button class="tab active" data-tab="open">Open</button></div>
          <ol id="threads-list"></ol>
        </aside>
      </main>
      <button id="toggle-threads">☰</button>
      <span id="threads-count"></span>
      <button id="close-threads">×</button>
      <div id="threads-scrim"></div>
      <div id="doc-title"></div>
      <div id="composer" class="hidden">
        <div id="composer-quote" class="composer-quote"></div>
        <div class="composer-inner">
          <div id="composer-avatar" class="composer-avatar"></div>
          <textarea id="composer-text" rows="1"></textarea>
          <button id="composer-submit">↑</button>
        </div>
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

function mount(ydoc: Y.Doc, canWrite = true) {
  chromeDom();
  const surface: ReviewSurface = {
    getSelectionRel: () => null,
    resolveRel: () => ({ from: 1, to: 2 }),
    scrollToPos: () => {},
    pulseRange: () => {},
    setThreadRanges: () => {},
    destroy: () => {},
  };
  const opts: ChromeOpts = {
    docId: 'd1',
    user: alice,
    ydoc,
    surface,
    whenSynced: (cb: () => void) => cb(),
    canWrite,
    selectHint: 'Select some text first',
    reanchorHint: '',
    getSelection: () => null,
    scope: new MountScope(),
  };
  const chrome = mountReviewChrome(opts);
  cleanups.push(() => {
    chrome.destroy?.();
    opts.scope?.dispose();
  });
  // The first paint, as the editor's sync gives it on a real page.
  chrome.redrawThreads();
  return document.getElementById('threads-list') as HTMLElement;
}

const card = (list: HTMLElement, id: string) =>
  list.querySelector<HTMLElement>(`.thread[data-thread-id="${id}"]`);
const releaseButton = (list: HTMLElement) =>
  list.querySelector<HTMLButtonElement>('button.held-release');

/** A doc with one posted thread by Alice, a held reply to it by Bob, and a
 *  held new thread by Bob. */
function docWithHeld(): Y.Doc {
  const ydoc = new Y.Doc();
  createThread(ydoc, {
    threadId: 't-posted',
    anchor: anchor(),
    createdBy: alice,
    firstComment: { id: 'c-posted', text: 'Is the heading right?' },
  });
  holdComment(ydoc, {
    threadId: 't-posted',
    anchor: anchor(),
    author: bob,
    comment: { id: 'c-held-reply', text: 'It should say Riverbend.' },
    replyTo: true,
  });
  holdComment(ydoc, {
    threadId: 't-held',
    anchor: anchor(),
    author: bob,
    comment: { id: 'c-held-new', text: 'Move the Saltmarsh table up.' },
    replyTo: false,
  });
  return ydoc;
}

describe('held comments on a doc page', () => {
  it('draws a held new thread as a thread, with the label', async () => {
    const list = mount(docWithHeld());
    await vi.waitFor(() => expect(card(list, 't-held')).not.toBeNull());
    const held = card(list, 't-held') as HTMLElement;
    expect(held.textContent).toContain('Move the Saltmarsh table up.');
    expect(held.textContent).toContain(LABEL);
  });

  it('draws a held reply inside the posted thread it answers', async () => {
    const list = mount(docWithHeld());
    await vi.waitFor(() => expect(card(list, 't-posted')).not.toBeNull());
    const posted = card(list, 't-posted') as HTMLElement;
    expect(posted.textContent).toContain(LABEL);
    // The reply is a comment in that thread, not a card of its own.
    expect(list.querySelectorAll('.thread[data-thread-id="t-posted"]')).toHaveLength(1);
  });

  it('offers the release, counting every held comment, and posts it', async () => {
    const posts: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal('fetch', (url: unknown, init?: RequestInit) => {
      posts.push({ url: String(url), body: JSON.parse(String(init?.body ?? 'null')) });
      return Promise.resolve(new Response('{}', { status: 200 }));
    });
    const list = mount(docWithHeld());
    await vi.waitFor(() => expect(releaseButton(list)).not.toBeNull());
    expect(releaseButton(list)?.textContent).toBe('Release 2 comments to agents');
    releaseButton(list)?.click();
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]?.url).toContain('docs/d1/held/release');
    expect(posts[0]?.body).toEqual({ author: alice });
  });

  it('hides the release from a reader who cannot write', async () => {
    const list = mount(docWithHeld(), false);
    await vi.waitFor(() => expect(card(list, 't-held')).not.toBeNull());
    expect(releaseButton(list)).toBeNull();
  });

  it('repaints an open page when a comment is held elsewhere', async () => {
    const ydoc = new Y.Doc();
    createThread(ydoc, {
      threadId: 't-posted',
      anchor: anchor(),
      createdBy: alice,
      firstComment: { id: 'c-posted', text: 'Is the heading right?' },
    });
    const list = mount(ydoc);
    await vi.waitFor(() => expect(card(list, 't-posted')).not.toBeNull());
    expect(list.textContent).not.toContain(LABEL);
    holdComment(ydoc, {
      threadId: 't-held',
      anchor: anchor(),
      author: bob,
      comment: { id: 'c-held-new', text: 'Move the Saltmarsh table up.' },
      replyTo: false,
    });
    await vi.waitFor(() => expect(card(list, 't-held')?.textContent).toContain(LABEL));
    await vi.waitFor(() =>
      expect(releaseButton(list)?.textContent).toBe('Release 1 comment to agents'),
    );
  });
});

describe('who is offered the release', () => {
  const tracker = (role: 'owner' | 'edit' | 'comment' | 'view' | null): DocAccessTracker => ({
    current: () => (role ? { role, mode: 'enforce' } : null),
    onChange: () => () => {},
  });
  const held = (role: Parameters<typeof tracker>[0]) =>
    createHeldRelease({
      docId: 'd1',
      ydoc: docWithHeld(),
      user: alice,
      canWrite: true,
      access: () => tracker(role),
    });

  it('an owner or editor is; a commenter or viewer is not', () => {
    expect(heldReleaseRow(held('owner'))).not.toBeNull();
    expect(heldReleaseRow(held('edit'))).not.toBeNull();
    expect(heldReleaseRow(held('comment'))).toBeNull();
    expect(heldReleaseRow(held('view'))).toBeNull();
  });

  it('a page whose socket has not said yet is, and the route judges', () => {
    expect(heldReleaseRow(held(null))).not.toBeNull();
  });
});
