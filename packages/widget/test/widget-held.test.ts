import { holdComment } from '@claude-workspaces/core';
import { createAnchor } from '@claude-workspaces/core/anchor/element';
import type { User } from '@claude-workspaces/core/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { mountHeld } from '../src/widget-held.ts';
import { mountPageList } from '../src/widget-page-list.ts';
import { renderThreadsInto } from '../src/widget-threads.ts';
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

function mounted(seed: (ydoc: Y.Doc) => void = () => {}) {
  const ydoc = new Y.Doc();
  thread(ydoc, 't-seats', here('seats'), T0, 'Which side gets the sun?');
  seed(ydoc);
  const el = widgetAt(ydoc, URL_HERE);
  el.shadow.innerHTML =
    '<div class="panel"><header class="panel-header"><div class="title">Feedback</div></header>' +
    '<div class="panel-threads"></div></div>';
  el.scheduleRender = () => renderThreadsInto(el);
  Object.assign(el, {
    opts: { serverUrl: 'https://board.test', workspaceId: 'w-harbor', docId: 'd-ferry' },
    authToken: null,
    kickPositions: () => {},
  });
  mountPageList(el);
  mountHeld(el);
  return { el, ydoc };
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
});
