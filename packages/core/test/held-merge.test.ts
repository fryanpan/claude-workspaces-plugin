import { describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { withHeld } from '../src/held-merge.ts';
import {
  createThread,
  holdComment,
  listHeldThreads,
  listThreads,
  setStatus,
} from '../src/index.ts';
import type { Anchor, User } from '../src/types.ts';

/**
 * What a person's page draws from posted and held threads (`held-merge.ts`).
 * Driven over a real Y.Doc written by the same helpers the server uses.
 */

const anchor = (text: string): Anchor =>
  ({ kind: 'element', fingerprint: { tag: 'P', text }, snippet: { text } }) as unknown as Anchor;
const bob: User = { id: 'user-bob', name: 'Bob', kind: 'known', color: '#2e7dd7' };
const alice: User = { id: 'user-alice', name: 'Alice', kind: 'known', color: '#c0392b' };

function docWithResolvedThread(): Y.Doc {
  const doc = new Y.Doc();
  createThread(doc, {
    threadId: 't-posted',
    anchor: anchor('Body.'),
    createdBy: alice,
    firstComment: { id: 'c-1', text: 'Is the Riverbend heading right?' },
  });
  setStatus(doc, 't-posted', 'resolved');
  return doc;
}

describe('withHeld', () => {
  it('folds a held reply into its posted thread, marked held', () => {
    const doc = docWithResolvedThread();
    holdComment(doc, {
      threadId: 't-posted',
      anchor: anchor('Body.'),
      author: bob,
      comment: { id: 'c-2', text: 'Not yet' },
      replyTo: true,
    });
    const [t] = withHeld(listThreads(doc), listHeldThreads(doc));
    expect(t?.comments.map((c) => [c.id, c.held ?? false])).toEqual([
      ['c-1', false],
      ['c-2', true],
    ]);
    expect(t?.commentCount).toBe(2);
  });

  it('shows a resolved thread open while a person’s reply to it waits', () => {
    const doc = docWithResolvedThread();
    expect(listThreads(doc)[0]?.status).toBe('resolved');
    holdComment(doc, {
      threadId: 't-posted',
      anchor: anchor('Body.'),
      author: bob,
      comment: { id: 'c-2', text: 'Not yet' },
      replyTo: true,
    });
    expect(withHeld(listThreads(doc), listHeldThreads(doc))[0]?.status).toBe('open');
  });

  it('leaves a resolved thread resolved when nothing waits on it', () => {
    const doc = docWithResolvedThread();
    expect(withHeld(listThreads(doc), listHeldThreads(doc))[0]?.status).toBe('resolved');
  });
});

describe('the one release control', () => {
  it('rides the thread holding the oldest waiting comment, with the doc-wide count', () => {
    const doc = new Y.Doc();
    createThread(doc, {
      threadId: 't-posted',
      anchor: anchor('Body.'),
      createdBy: alice,
      firstComment: { id: 'c-1', text: 'Is the Riverbend heading right?' },
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(2_000);
    holdComment(doc, {
      threadId: 't-new',
      anchor: anchor('Body.'),
      author: bob,
      comment: { id: 'c-3', text: 'Saltmarsh table first' },
      replyTo: false,
    });
    vi.setSystemTime(1_000);
    holdComment(doc, {
      threadId: 't-posted',
      anchor: anchor('Body.'),
      author: bob,
      comment: { id: 'c-2', text: 'Not yet' },
      replyTo: true,
    });
    vi.useRealTimers();
    const threads = withHeld(listThreads(doc), listHeldThreads(doc));
    expect(threads.map((t) => [t.id, t.heldRelease])).toEqual([
      ['t-posted', 2],
      ['t-new', undefined],
    ]);
  });

  it('is on no thread when nothing waits', () => {
    const doc = docWithResolvedThread();
    expect(withHeld(listThreads(doc), []).some((t) => t.heldRelease !== undefined)).toBe(false);
  });
});
