import type { Comment, Thread, User } from '@claude-workspaces/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { COMPOSER_MOUNTED_EVENT } from '../src/md-composer.ts';
import { SIZES_OWN_SLOTS, installSlotRemeasure } from '../src/thread-morph.ts';
import { ThreadPanel } from '../src/threads.ts';

/**
 * An agent's reply measures the card it changed, not every card on the page.
 *
 * Measuring a folding slot reads `offsetHeight`, and on a page whose layout is
 * dirty that read lays the whole page out. On a phone with 40 threads and two
 * agents posting, every reply measured all 40 cards in the drawer (and again
 * in the margin and inline), and every reply editor that mounted measured
 * every card in the document. Typed letters waited seconds behind it.
 *
 * happy-dom has no layout, so the test counts which cards had a face read.
 */

const bob: User = { id: 'u2', name: 'Bob', kind: 'known', color: '#d72e7d' };
const alice: User = { id: 'u1', name: 'Alice', kind: 'known', color: '#2e7dd7' };

let seq = 1_700_000_000_000;
function comment(text: string): Comment {
  seq += 1000;
  return { id: `c${seq}`, author: bob, text, ts: seq };
}

function thread(id: string): Thread {
  const c = comment(`opening ${id}`);
  return {
    id,
    status: 'open',
    anchor: { kind: 'text-range', snippet: { text: `snippet ${id}` } } as Thread['anchor'],
    createdBy: bob,
    commentCount: 1,
    lastActivity: c.ts,
    comments: [c],
  };
}

function withReply(t: Thread): Thread {
  const c = comment('Riverbend checked.');
  return {
    ...t,
    comments: [...t.comments, c],
    commentCount: t.commentCount + 1,
    lastActivity: c.ts,
  };
}

/** Every card whose faces had `offsetHeight` read since the last `take()`. */
function recordMeasuredCards(): { take: () => Set<string> } {
  let read = new Set<string>();
  const proto = HTMLElement.prototype;
  const original = Object.getOwnPropertyDescriptor(proto, 'offsetHeight');
  vi.spyOn(proto, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    const card = this.closest<HTMLElement>('.thread');
    if (card?.dataset.threadId && this.matches('.thread-slot > *')) read.add(card.dataset.threadId);
    return original?.get ? (original.get.call(this) as number) : 0;
  });
  return {
    take: () => {
      const out = read;
      read = new Set();
      return out;
    },
  };
}

function panelIn(container: HTMLElement): ThreadPanel {
  return new ThreadPanel({
    container,
    currentUser: alice,
    onThreadClick: () => {},
    onReply: () => {},
    onResolve: () => {},
    onReopen: () => {},
    onReanchor: () => {},
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

describe('measuring folding slots', () => {
  it('a reply measures only the card it rebuilt in the drawer', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const panel = panelIn(container);
    const measured = recordMeasuredCards();
    const threads = ['t1', 't2', 't3'].map(thread);
    panel.setThreads(threads);
    // POSITIVE CONTROL: the first render measures every card, so the spy
    // sees a measurement when one happens.
    expect(measured.take()).toEqual(new Set(['t1', 't2', 't3']));

    panel.setThreads(threads.map((t) => (t.id === 't2' ? withReply(t) : t)));
    expect(measured.take()).toEqual(new Set(['t2']));
  });

  it('a reply editor mounting measures only the card it mounted in', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    panelIn(container).setThreads(['t1', 't2', 't3'].map(thread));
    const scope = {
      listen: (t: EventTarget, type: string, h: EventListenerOrEventListenerObject) =>
        t.addEventListener(type, h),
    };
    installSlotRemeasure(scope);
    const measured = recordMeasuredCards();

    const card = container.querySelector<HTMLElement>('[data-thread-id="t2"]') as HTMLElement;
    card
      .querySelector('.thread-slot > *')
      ?.dispatchEvent(new CustomEvent(COMPOSER_MOUNTED_EVENT, { bubbles: true }));
    await Promise.resolve();
    expect(measured.take()).toEqual(new Set(['t2']));

    // A column that measures its own cards is left to do so.
    container.setAttribute(SIZES_OWN_SLOTS, '');
    card
      .querySelector('.thread-slot > *')
      ?.dispatchEvent(new CustomEvent(COMPOSER_MOUNTED_EVENT, { bubbles: true }));
    await Promise.resolve();
    expect(measured.take()).toEqual(new Set());

    // POSITIVE CONTROL: a window resize still measures every card.
    window.dispatchEvent(new Event('resize'));
    expect(measured.take()).toEqual(new Set(['t1', 't2', 't3']));
  });
});
