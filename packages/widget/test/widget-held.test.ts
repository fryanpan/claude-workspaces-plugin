import { holdComment } from '@claude-workspaces/core';
import { createAnchor } from '@claude-workspaces/core/anchor/element';
import type { Thread, User } from '@claude-workspaces/core/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { mountHeld } from '../src/widget-held.ts';
import { mountPageList } from '../src/widget-page-list.ts';
import { renderThreadsInto, showThreadPopover } from '../src/widget-threads.ts';
import type { FeedbackWidgetEl } from '../src/widget.ts';
import { ALICE, pinOf, thread, widgetAt } from './page-fixture.ts';

/**
 * A commenter's held comments on a mock (widget-held.ts).
 *
 * A board member whose level is `comment` has their comments written to the
 * doc's `heldThreads` root. The widget read `threads` alone, so the
 * commenter's comment vanished from the mock the moment they posted it, and
 * an editor had nothing to read or release. Driven through the widget's
 * renderer with the comment view and the held layer mounted, as
 * `mockup-live.js` mounts them. Fixture names only; the clock is injected.
 */

const T0 = 1_760_000_000_000;
const MOCK = '/workspaces/w-harbor/mockups/d-ferry';
const URL_HERE = `${MOCK}?cw-frame=1#book`;
const BOB: User = { id: 'u-bob', name: 'Bob', kind: 'known', color: '#e36f1e' };
const LABEL = 'Waiting for an editor';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.spyOn(window, 'matchMedia').mockImplementation(
    (q: string) => ({ matches: false, media: q }) as MediaQueryList,
  );
  localStorage.setItem('cfw:seen:', '{}');
  history.replaceState(null, '', URL_HERE);
  document.body.innerHTML =
    '<main><p id="seats">Choose a seat</p><button id="pay">Pay £18.40</button></main>';
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
  localStorage.clear();
  history.replaceState(null, '', '/');
});

const here = (id: string) => ({
  ...createAnchor(document.getElementById(id) as HTMLElement),
  context: { url: URL_HERE },
});

function holdNew(ydoc: Y.Doc): void {
  holdComment(ydoc, {
    threadId: 't-held',
    anchor: here('pay'),
    author: BOB,
    comment: { id: 'c-held-new', text: 'Show the Saltmarsh fee first' },
    replyTo: false,
  });
}

/** The access frame the server sends a doc socket as it opens. */
function levelFrame(role: string): ArrayBuffer {
  const json = new TextEncoder().encode(JSON.stringify({ role, mode: 'enforce' }));
  const frame = new Uint8Array(2 + json.length);
  frame[0] = 4;
  frame[1] = json.length;
  frame.set(json, 2);
  return frame.buffer;
}

/** The widget's doc socket, as far as the level is concerned. */
function socket(ydoc: Y.Doc, status: 'connecting' | 'open') {
  const ws = new EventTarget();
  const client = { ydoc, ws, status, onStatus: () => {}, reconnect: vi.fn() };
  const tell = (role: string) =>
    ws.dispatchEvent(new MessageEvent('message', { data: levelFrame(role) }));
  return { client, tell };
}

function mounted(
  seed: (ydoc: Y.Doc) => void = () => {},
  o: { role?: string | null; status?: 'connecting' | 'open' } = {},
) {
  const ydoc = new Y.Doc();
  thread(ydoc, 't-seats', here('seats'), T0, 'Which side gets the sun?');
  seed(ydoc);
  const el = widgetAt(ydoc, URL_HERE);
  el.shadow.innerHTML =
    '<div class="panel"><header class="panel-header"><div class="title">Feedback</div></header>' +
    '<div class="panel-threads"></div></div>';
  el.scheduleRender = () => renderThreadsInto(el);
  const sock = socket(ydoc, o.status ?? 'connecting');
  Object.assign(el, {
    client: sock.client,
    opts: { serverUrl: 'https://board.test', workspaceId: 'w-harbor', docId: 'd-ferry' },
    authToken: null,
    kickPositions: () => {},
  });
  mountPageList(el);
  mountHeld(el);
  const role = o.role === undefined ? 'edit' : o.role;
  if (role) sock.tell(role);
  return { el, ydoc, sock };
}

const row = (el: FeedbackWidgetEl, id: string) =>
  el.shadow.querySelector<HTMLElement>(`.panel-threads .thread[data-thread-id="${id}"]`);
const bar = (el: FeedbackWidgetEl) => el.shadow.querySelector<HTMLElement>('.cw-held-bar');
const releaseButton = (el: FeedbackWidgetEl) =>
  el.shadow.querySelector<HTMLButtonElement>('.cw-held-bar button');

describe('held comments on a mock', () => {
  it('lists a held new thread with its label, and pins it where it was made', () => {
    const { el } = mounted(holdNew);
    expect(row(el, 't-held')?.textContent).toContain('Show the Saltmarsh fee first');
    expect(row(el, 't-held')?.textContent).toContain(LABEL);
    expect(pinOf(el, 't-held')).toBeDefined();
  });

  it('folds a held reply into the posted thread it answers', () => {
    const { el } = mounted((ydoc) =>
      holdComment(ydoc, {
        threadId: 't-seats',
        anchor: here('seats'),
        author: BOB,
        comment: { id: 'c-held-reply', text: 'The left, after noon' },
        replyTo: true,
      }),
    );
    expect(
      el.shadow.querySelectorAll('.panel-threads .thread[data-thread-id="t-seats"]'),
    ).toHaveLength(1);
    expect(releaseButton(el)?.textContent).toBe('Release 1 comment to agents');
  });

  it('shows no release bar with nothing held, and one when a comment is held live', () => {
    const { el, ydoc } = mounted();
    expect(bar(el)?.hidden).toBe(true);
    holdNew(ydoc);
    expect(bar(el)?.hidden).toBe(false);
    expect(releaseButton(el)?.textContent).toBe('Release 1 comment to agents');
    expect(row(el, 't-held')).not.toBeNull();
  });

  it('the release posts to the doc’s route as the reader', async () => {
    const posts: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal('fetch', (url: unknown, init?: RequestInit) => {
      posts.push({ url: String(url), body: JSON.parse(String(init?.body ?? 'null')) });
      return Promise.resolve(new Response('{}', { status: 200 }));
    });
    const { el } = mounted(holdNew);
    releaseButton(el)?.click();
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({
      url: 'https://board.test/workspaces/w-harbor/docs/d-ferry/held/release',
      body: { author: ALICE },
    });
  });

  it('a refusal says, in place, that only an editor can release', async () => {
    vi.stubGlobal('fetch', () => Promise.resolve(new Response('{}', { status: 403 })));
    const { el } = mounted(holdNew);
    releaseButton(el)?.click();
    await vi.waitFor(() =>
      expect(bar(el)?.textContent).toContain('Only an editor can release these.'),
    );
    expect(releaseButton(el)?.disabled).toBe(false);
  });

  it('offers the release only to an owner or editor, once the socket says', () => {
    const before = mounted(holdNew, { role: null });
    expect(bar(before.el)?.hidden, 'offered before the level was known').toBe(true);
    before.sock.tell('edit');
    expect(bar(before.el)?.hidden).toBe(false);
    for (const role of ['comment', 'view']) {
      const { el } = mounted(holdNew, { role });
      expect(bar(el)?.hidden, role).toBe(true);
      expect(row(el, 't-held'), role).not.toBeNull();
    }
  });

  it('reopens an open socket once to hear the level it missed, only while comments wait', () => {
    const waiting = mounted(holdNew, { role: null, status: 'open' });
    expect(waiting.sock.client.reconnect).toHaveBeenCalledTimes(1);
    waiting.el.scheduleRender();
    expect(waiting.sock.client.reconnect).toHaveBeenCalledTimes(1);
    const none = mounted(() => {}, { role: null, status: 'open' });
    expect(none.sock.client.reconnect).not.toHaveBeenCalled();
  });

  it('a held new thread’s popover takes no reply or resolve', async () => {
    const { el } = mounted(holdNew);
    const t: Thread = {
      id: 't-held',
      anchor: here('pay'),
      status: 'open',
      createdBy: BOB,
      commentCount: 1,
      lastActivity: T0,
      comments: [
        { id: 'c-held-new', author: BOB, text: 'Show the Saltmarsh fee first', ts: T0, held: true },
      ],
    };
    Object.assign(el, { activeThread: 't-held' });
    showThreadPopover(el, t, 0, 0);
    const pop = el.shadow.querySelector<HTMLElement>('.thread-popover');
    await vi.waitFor(() => expect(pop?.querySelector<HTMLElement>('.actions')?.hidden).toBe(true));
    expect(pop?.textContent).toContain(LABEL);
  });

  it('pins no held reply: it stands under its posted thread’s id', () => {
    const { el } = mounted((ydoc) => {
      holdComment(ydoc, {
        threadId: 't-seats',
        anchor: here('seats'),
        author: BOB,
        comment: { id: 'c-held-reply', text: 'The left, after noon' },
        replyTo: true,
      });
      // The posted thread is not listed here, so the held reply stands as a
      // row of its own, found on this page.
      ydoc.getMap('threads').delete('t-seats');
    });
    expect(row(el, 't-seats')?.textContent).toContain('The left, after noon');
    expect(pinOf(el, 't-seats')).toBeUndefined();
  });
});
