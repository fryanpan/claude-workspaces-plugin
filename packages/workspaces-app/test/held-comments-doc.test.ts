import {
  type Anchor,
  type User,
  createThread,
  holdComment,
  setStatus,
} from '@claude-workspaces/core';
import type { FeedbackClient } from '@claude-workspaces/core';
import * as encoding from 'lib0/encoding';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { type DocAccessTracker, MSG_ACCESS, trackDocAccess } from '../src/doc-access.ts';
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

type Role = 'owner' | 'edit' | 'comment' | 'view';

/**
 * The doc's live socket, as far as the level is concerned: the real tracker
 * (`trackDocAccess`) over a socket the test hands frames to. `tell` sends
 * the access frame the server sends a socket at connect.
 */
function socketFor(ydoc: Y.Doc): { tell: (role: Role) => void } {
  const ws = new EventTarget();
  let onStatus: ((s: 'open') => void) | null = null;
  const client = {
    ydoc,
    ws,
    onStatus: (cb: (s: 'open') => void) => {
      onStatus = cb;
    },
  } as unknown as FeedbackClient;
  trackDocAccess(client, () => {});
  return {
    tell(role) {
      onStatus?.('open');
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MSG_ACCESS);
      encoding.writeVarString(enc, JSON.stringify({ role, mode: 'enforce' }));
      const frame = encoding.toUint8Array(enc);
      ws.dispatchEvent(new MessageEvent('message', { data: frame.buffer }));
    },
  };
}

function mount(ydoc: Y.Doc, o: { canWrite?: boolean; role?: Role | null; user?: User } = {}) {
  chromeDom();
  const socket = socketFor(ydoc);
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
    user: o.user ?? alice,
    ydoc,
    surface,
    whenSynced: (cb: () => void) => cb(),
    canWrite: o.canWrite ?? true,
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
  const role = o.role === undefined ? 'edit' : o.role;
  if (role) socket.tell(role);
  return { list: document.getElementById('threads-list') as HTMLElement, socket };
}

const card = (list: HTMLElement, id: string) =>
  list.querySelector<HTMLElement>(`.thread[data-thread-id="${id}"]`);
const releaseButtons = (list: HTMLElement) => [
  ...list.querySelectorAll<HTMLButtonElement>('button.held-release'),
];
/** The release control a reader can see: drawn, and not hidden. */
const shownRelease = (list: HTMLElement) =>
  releaseButtons(list).find((b) => !b.closest<HTMLElement>('[hidden]')) ?? null;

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
    const { list } = mount(docWithHeld());
    await vi.waitFor(() => expect(card(list, 't-held')).not.toBeNull());
    const held = card(list, 't-held') as HTMLElement;
    expect(held.textContent).toContain('Move the Saltmarsh table up.');
    expect(held.textContent).toContain(LABEL);
  });

  it('draws a held reply inside the posted thread it answers', async () => {
    const { list } = mount(docWithHeld());
    await vi.waitFor(() => expect(card(list, 't-posted')).not.toBeNull());
    const posted = card(list, 't-posted') as HTMLElement;
    expect(posted.textContent).toContain(LABEL);
    // The reply is a comment in that thread, not a card of its own.
    expect(list.querySelectorAll('.thread[data-thread-id="t-posted"]')).toHaveLength(1);
  });

  it('a held new thread takes no reply, resolve or answer — no route knows it', async () => {
    const ydoc = new Y.Doc();
    holdComment(ydoc, {
      threadId: 't-held',
      anchor: anchor(),
      author: bob,
      comment: {
        id: 'c-held-q',
        text: 'Which Saltmarsh table?',
        review: { shape: 'review', headline: 'Which table moves?' },
      },
      replyTo: false,
    });
    const { list } = mount(ydoc);
    await vi.waitFor(() => expect(card(list, 't-held')).not.toBeNull());
    const held = card(list, 't-held') as HTMLElement;
    expect(held.querySelector('textarea'), 'a reply box').toBeNull();
    expect(held.querySelector('.thread-resolve'), 'a Resolve').toBeNull();
    expect(held.querySelector('.thread-answer-input, .thread-item-card'), 'an Answer').toBeNull();
    expect(held.textContent).toContain(LABEL);
  });

  it('a held reply in a posted thread offers no answer and shows no receipt', async () => {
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
      comment: {
        id: 'c-held-q',
        text: 'Should it say Riverbend?',
        review: { shape: 'review', headline: 'Rename the heading?' },
      },
      replyTo: true,
    });
    // Bob's own page: his comments carry a receipt once they are sent.
    const { list } = mount(ydoc, { user: bob });
    await vi.waitFor(() => expect(card(list, 't-posted')).not.toBeNull());
    const posted = card(list, 't-posted') as HTMLElement;
    expect(posted.querySelector('.thread-answer-input, .thread-item-card')).toBeNull();
    expect(posted.querySelector('.cw-receipt'), 'a held comment showed a delivery mark').toBeNull();
    // The thread itself still takes replies: it is posted.
    expect(posted.querySelector('textarea')).not.toBeNull();
  });

  it('shows a resolved thread open while a held reply waits on it', async () => {
    const ydoc = new Y.Doc();
    createThread(ydoc, {
      threadId: 't-posted',
      anchor: anchor(),
      createdBy: alice,
      firstComment: { id: 'c-posted', text: 'Is the heading right?' },
    });
    setStatus(ydoc, 't-posted', 'resolved');
    holdComment(ydoc, {
      threadId: 't-posted',
      anchor: anchor(),
      author: bob,
      comment: { id: 'c-held-reply', text: 'Not quite.' },
      replyTo: true,
    });
    const { list } = mount(ydoc);
    // The Open tab is the one the list shows.
    await vi.waitFor(() => expect(card(list, 't-posted')).not.toBeNull());
    expect(card(list, 't-posted')?.classList.contains('status-open')).toBe(true);
  });

  it('offers the release once on the page, counting every held comment, and posts it', async () => {
    const posts: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal('fetch', (url: unknown, init?: RequestInit) => {
      posts.push({ url: String(url), body: JSON.parse(String(init?.body ?? 'null')) });
      return Promise.resolve(new Response('{}', { status: 200 }));
    });
    const { list } = mount(docWithHeld());
    await vi.waitFor(() => expect(shownRelease(list)).not.toBeNull());
    expect(releaseButtons(list), 'the release repeated down the column').toHaveLength(1);
    expect(shownRelease(list)?.textContent).toBe('Release 2 comments to agents');
    shownRelease(list)?.click();
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]?.url).toContain('docs/d1/held/release');
    expect(posts[0]?.body).toEqual({ author: alice });
  });

  it('shows the release only once the socket says this reader may edit', async () => {
    const { list, socket } = mount(docWithHeld(), { role: null });
    await vi.waitFor(() => expect(card(list, 't-held')).not.toBeNull());
    expect(shownRelease(list), 'offered before the level was known').toBeNull();
    socket.tell('edit');
    await vi.waitFor(() => expect(shownRelease(list)).not.toBeNull());
  });

  it('hides the release from a commenter, and from a reader who cannot write', async () => {
    const commenter = mount(docWithHeld(), { role: 'comment' });
    await vi.waitFor(() => expect(card(commenter.list, 't-held')).not.toBeNull());
    expect(shownRelease(commenter.list)).toBeNull();
    document.body.innerHTML = '';
    const reader = mount(docWithHeld(), { canWrite: false });
    await vi.waitFor(() => expect(card(reader.list, 't-held')).not.toBeNull());
    expect(shownRelease(reader.list)).toBeNull();
  });

  it('repaints an open page when a comment is held elsewhere', async () => {
    const ydoc = new Y.Doc();
    createThread(ydoc, {
      threadId: 't-posted',
      anchor: anchor(),
      createdBy: alice,
      firstComment: { id: 'c-posted', text: 'Is the heading right?' },
    });
    const { list } = mount(ydoc);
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
      expect(shownRelease(list)?.textContent).toBe('Release 1 comment to agents'),
    );
  });
});

describe('who is offered the release', () => {
  const tracker = (role: Role | null): DocAccessTracker => ({
    current: () => (role ? { role, mode: 'enforce' } : null),
    onChange: () => () => {},
  });
  const shown = (role: Role | null) => {
    const row = heldReleaseRow(
      createHeldRelease({ docId: 'd1', user: alice, canWrite: true, access: () => tracker(role) }),
      2,
    );
    return row !== null && !row.hidden;
  };

  it('an owner or editor is; a commenter or viewer is not', () => {
    expect(shown('owner')).toBe(true);
    expect(shown('edit')).toBe(true);
    expect(shown('comment')).toBe(false);
    expect(shown('view')).toBe(false);
  });

  it('nobody is before the socket has said', () => {
    expect(shown(null)).toBe(false);
  });
});
