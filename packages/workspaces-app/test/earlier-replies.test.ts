import type { Comment, Thread, User } from '@claude-workspaces/core';
import { afterEach, describe, expect, it } from 'vitest';
import { SHOWN_REPLIES, _resetEarlierRepliesForTest } from '../src/doc/earlier-replies.ts';
import { COMPOSER_MOUNTED_EVENT } from '../src/md-composer.ts';
import { isFoldingTap, syncFaceVisibility } from '../src/thread-morph.ts';
import { ThreadPanel } from '../src/threads.ts';

/**
 * A long thread shows its newest replies and folds the older ones behind
 * "N earlier replies", which opens them in place. Every card is built up to
 * three times on the doc page, with both faces, so a thread of 25 agent
 * replies cost 25 rows per copy whether or not anybody read them.
 */

const bob: User = { id: 'u2', name: 'Bob', kind: 'known', color: '#d72e7d' };
const alice: User = { id: 'u1', name: 'Alice', kind: 'known', color: '#2e7dd7' };

function thread(id: string, replies: number): Thread {
  const comments: Comment[] = [];
  for (let i = 0; i <= replies; i++)
    comments.push({
      id: `${id}-c${i}`,
      author: i ? bob : alice,
      text: `message ${i}`,
      ts: 1_700_000_000_000 + i,
    });
  return {
    id,
    status: 'open',
    anchor: { kind: 'text-range', snippet: { text: `snippet ${id}` } } as Thread['anchor'],
    createdBy: alice,
    commentCount: comments.length,
    lastActivity: comments[comments.length - 1]?.ts ?? 0,
    comments,
  };
}

function card(t: Thread): HTMLElement {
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
  const el = panel.renderThread(t);
  container.appendChild(el);
  return el;
}

const rows = (el: HTMLElement) =>
  Array.from(el.querySelectorAll('.comments > .comment')).map((r) =>
    r.querySelector('.body')?.textContent?.trim(),
  );
const more = (el: HTMLElement) => el.querySelector<HTMLButtonElement>('.thread-earlier-replies');

afterEach(() => {
  _resetEarlierRepliesForTest();
  document.body.innerHTML = '';
});

describe('earlier replies', () => {
  it('folds all but the newest replies behind one control, and opens them in place', () => {
    const t = thread('t1', 6);
    const el = card(t);
    expect(rows(el)).toEqual(['message 5', 'message 6']);
    expect(more(el)?.textContent).toBe('4 earlier replies');

    more(el)?.click();
    expect(rows(el)).toEqual([
      'message 1',
      'message 2',
      'message 3',
      'message 4',
      'message 5',
      'message 6',
    ]);
    expect(more(el)).toBeNull();

    // A card rebuilt for the next reply keeps them open.
    const rebuilt = card(thread('t1', 7));
    expect(rows(rebuilt)).toHaveLength(7);
    expect(more(rebuilt)).toBeNull();
  });

  it('shows every reply when folding would hide fewer than two', () => {
    const el = card(thread('t2', SHOWN_REPLIES + 1));
    expect(rows(el)).toHaveLength(SHOWN_REPLIES + 1);
    expect(more(el)).toBeNull();
  });

  it('opening them asks every surface to measure the card again, and keeps focus on the card', () => {
    const el = card(thread('t3', 6));
    // Unfolded, as a reader sees it: a folded card's detail face is inert.
    el.classList.add('expanded');
    syncFaceVisibility(el, true);
    const announced: EventTarget[] = [];
    document.addEventListener(COMPOSER_MOUNTED_EVENT, (e) =>
      announced.push(e.target as EventTarget),
    );
    const button = more(el) as HTMLButtonElement;
    // The control is a button, so a tap on it is not a tap that folds the card.
    expect(isFoldingTap(button)).toBe(false);
    button.focus();
    button.click();
    expect(announced).toHaveLength(1);
    expect(el.contains(announced[0] as Node)).toBe(true);
    expect(document.activeElement?.querySelector('.body')?.textContent?.trim()).toBe('message 1');
  });
});
