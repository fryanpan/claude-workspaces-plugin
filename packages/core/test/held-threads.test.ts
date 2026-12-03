import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  createThread,
  heldSummary,
  holdComment,
  listHeldThreads,
  listThreads,
  releaseHeld,
  replaceHeldAnchor,
  setHeldCommentText,
  setStatus,
} from '../src/index.ts';
import type { Anchor, User } from '../src/types.ts';

const anchor = (text: string): Anchor =>
  ({ kind: 'element', fingerprint: { tag: 'P', text }, snippet: { text } }) as unknown as Anchor;
const bob: User = { id: 'user-bob', name: 'Bob', kind: 'known', color: '#2e7dd7' };
const alice: User = { id: 'user-alice', name: 'Alice', kind: 'known', color: '#c0392b' };

describe('held threads', () => {
  it('keeps a held comment out of the threads every agent reads', () => {
    const doc = new Y.Doc();
    holdComment(doc, {
      threadId: 't-new',
      anchor: anchor('Body.'),
      author: bob,
      comment: { id: 'c-1', text: 'move the banner' },
      replyTo: false,
    });
    expect(listThreads(doc)).toEqual([]);
    expect(listHeldThreads(doc).map((t) => t.comments[0]?.text)).toEqual(['move the banner']);
    expect(heldSummary(doc)?.count).toBe(1);
  });

  it('releases a new thread whole and a reply onto its posted thread, in one update', () => {
    const doc = new Y.Doc();
    createThread(doc, {
      threadId: 't-posted',
      anchor: anchor('Head.'),
      createdBy: alice,
      firstComment: { id: 'c-a', text: 'the heading reads oddly' },
    });
    holdComment(doc, {
      threadId: 't-new',
      anchor: anchor('Body.'),
      author: bob,
      comment: { id: 'c-1', text: 'move the banner' },
      replyTo: false,
    });
    holdComment(doc, {
      threadId: 't-posted',
      anchor: anchor('Head.'),
      author: bob,
      comment: { id: 'c-2', text: 'agreed' },
      replyTo: true,
    });
    expect(setHeldCommentText(doc, 't-new', 'c-1', 'move the banner left')).toBe(true);
    expect(replaceHeldAnchor(doc, 't-new', anchor('Footer.'))?.anchor).toEqual(anchor('Footer.'));

    let updates = 0;
    doc.on('update', () => updates++);
    const released = releaseHeld(doc);
    expect(updates).toBe(1);
    expect(released.comments).toBe(2);
    expect(released.threadIds.sort()).toEqual(['t-new', 't-posted']);
    expect(heldSummary(doc)).toBeNull();

    const threads = Object.fromEntries(listThreads(doc).map((t) => [t.id, t]));
    expect(threads['t-posted']?.comments.map((c) => [c.id, c.text])).toEqual([
      ['c-a', 'the heading reads oddly'],
      ['c-2', 'agreed'],
    ]);
    expect(threads['t-new']?.comments.map((c) => [c.id, c.author.id, c.text])).toEqual([
      ['c-1', 'user-bob', 'move the banner left'],
    ]);
    expect(threads['t-new']?.anchor).toEqual(anchor('Footer.'));
  });

  it('turns a held reply whose thread has gone into a thread of its own', () => {
    const doc = new Y.Doc();
    holdComment(doc, {
      threadId: 't-gone',
      anchor: anchor('Body.'),
      author: bob,
      comment: { id: 'c-1', text: 'still here' },
      replyTo: true,
    });
    releaseHeld(doc);
    expect(listThreads(doc).map((t) => t.comments[0]?.text)).toEqual(['still here']);
  });

  it('reopens a resolved thread a released reply joins, as a person’s reply does', () => {
    const doc = new Y.Doc();
    createThread(doc, {
      threadId: 't-done',
      anchor: anchor('Head.'),
      createdBy: alice,
      firstComment: { id: 'c-a', text: 'fixed the heading' },
    });
    setStatus(doc, 't-done', 'resolved');
    holdComment(doc, {
      threadId: 't-done',
      anchor: anchor('Head.'),
      author: bob,
      comment: { id: 'c-2', text: 'not quite' },
      replyTo: true,
    });
    releaseHeld(doc);
    expect(listThreads(doc).map((t) => [t.id, t.status])).toEqual([['t-done', 'open']]);
  });
});
