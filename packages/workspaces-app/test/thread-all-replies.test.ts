import type { Comment, Thread, User } from '@claude-workspaces/core';
import { afterEach, describe, expect, it } from 'vitest';
import { ThreadPanel } from '../src/threads.ts';

/**
 * A thread shows every reply, however long it is. `ThreadPanel.renderThread`
 * is the one card renderer the doc margin, the mobile drawer, mockup
 * comments, task threads and Home all use, so this card is every surface's.
 * It used to fold all but the newest two behind "N earlier replies", and the
 * owner, reading a long thread, asked for the fold to go.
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

afterEach(() => {
  document.body.innerHTML = '';
});

describe('a thread shows every reply', () => {
  it('renders all 20 replies of a 20-reply thread, oldest first, with no fold control', () => {
    const el = card(thread('t1', 20));
    expect(rows(el)).toEqual(Array.from({ length: 20 }, (_, i) => `message ${i + 1}`));
    // Nothing in the reply list is a control: no "N earlier replies" button.
    expect(el.querySelector('.comments > button')).toBeNull();
    expect(el.textContent).not.toMatch(/earlier repl/i);
  });

  it('a card rebuilt for the next reply still shows every reply', () => {
    card(thread('t2', 20));
    const rebuilt = card(thread('t2', 21));
    expect(rows(rebuilt)).toHaveLength(21);
    expect(rebuilt.querySelector('.comments > button')).toBeNull();
  });
});
