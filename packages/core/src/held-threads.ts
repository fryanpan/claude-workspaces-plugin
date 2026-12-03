/**
 * A commenter's comments, held until an editor releases them.
 *
 * A board member whose level is `comment` may comment, but their words do not
 * reach an agent until a trusted editor has read them and released them. So
 * their comments are not written into the doc's `threads` map at all: they go
 * into a second root, `heldThreads`, with the same shape. Every reader that
 * serves an agent — the thread routes, the MCP tools, the event stream, the
 * summaries, the review queue's thread rows — reads `threads`, so a held
 * comment is out of their reach by construction rather than by a filter each
 * of them has to remember.
 *
 * People still see them: the doc's Yjs socket syncs every root, so an editor's
 * page draws a held comment, and the commenter's page keeps showing their own.
 *
 * One held entry per thread id. A new thread by a commenter is held whole; a
 * commenter's reply to a thread that already exists is held under THAT
 * thread's id with `replyTo` set, so a release appends it to the thread.
 *
 * `releaseHeld` moves every entry into `threads` in one transaction, keeping
 * each comment's id, author and timestamp, and empties the root.
 */
import * as Y from 'yjs';
import { YKey, getThreads, readThread, setStatus } from './schema.ts';
import type { Anchor, Comment, Thread, User } from './types.ts';

export function getHeldThreads(doc: Y.Doc): Y.Map<Y.Map<unknown>> {
  return doc.getMap(YKey.heldThreads) as Y.Map<Y.Map<unknown>>;
}

/** The fields a held comment carries. The same as a posted one's. */
export type HeldComment = Pick<
  Comment,
  'id' | 'text' | 'review' | 'voice' | 'pageEdits' | 'pageSuggestion' | 'via' | 'addressedTo'
>;

const EXTRAS = ['review', 'voice', 'pageEdits', 'pageSuggestion', 'via', 'addressedTo'] as const;

function commentMap(author: User, comment: HeldComment, ts: number): Y.Map<unknown> {
  const cm = new Y.Map<unknown>();
  cm.set('id', comment.id);
  cm.set('author', author);
  cm.set('text', comment.text);
  cm.set('ts', ts);
  for (const k of EXTRAS) if (comment[k]) cm.set(k, comment[k]);
  return cm;
}

/**
 * Hold a comment. With `replyTo` false it starts a held thread at `anchor`;
 * with `replyTo` true it is a reply to the posted thread `threadId`, and
 * `anchor` is that thread's, copied so a page can place it.
 */
export function holdComment(
  doc: Y.Doc,
  args: {
    threadId: string;
    anchor: Anchor;
    author: User;
    comment: HeldComment;
    replyTo: boolean;
  },
): Thread {
  const held = getHeldThreads(doc);
  const now = Date.now();
  doc.transact(() => {
    let threadMap = held.get(args.threadId);
    if (!threadMap) {
      threadMap = new Y.Map<unknown>();
      threadMap.set('anchor', args.anchor);
      threadMap.set('status', 'open');
      threadMap.set('createdBy', args.author);
      threadMap.set('createdAt', now);
      threadMap.set('comments', new Y.Array<Y.Map<unknown>>());
      if (args.replyTo) threadMap.set('replyTo', true);
      held.set(args.threadId, threadMap);
    }
    const comments = threadMap.get('comments') as Y.Array<Y.Map<unknown>>;
    comments.push([commentMap(args.author, args.comment, now)]);
  });
  const t = readThread(held.get(args.threadId) as Y.Map<unknown>, args.threadId);
  if (!t) throw new Error('holding the comment failed');
  return t;
}

/** A held thread, and whether it is replies to a posted thread. */
export interface HeldThread extends Thread {
  replyTo: boolean;
}

export function listHeldThreads(doc: Y.Doc): HeldThread[] {
  const out: HeldThread[] = [];
  getHeldThreads(doc).forEach((threadMap, id) => {
    const t = readThread(threadMap, id);
    if (t) out.push({ ...t, replyTo: threadMap.get('replyTo') === true });
  });
  return out;
}

/** How many comments are held on this doc. */
export function heldCommentCount(doc: Y.Doc): number {
  let n = 0;
  getHeldThreads(doc).forEach((threadMap) => {
    const comments = threadMap.get('comments') as Y.Array<unknown> | undefined;
    n += comments?.length ?? 0;
  });
  return n;
}

/** How many comments are held, and when the oldest was written; null when
 *  none are. */
export function heldSummary(doc: Y.Doc): { count: number; since: number } | null {
  let count = 0;
  let since = Number.POSITIVE_INFINITY;
  getHeldThreads(doc).forEach((threadMap) => {
    const comments = threadMap.get('comments') as Y.Array<Y.Map<unknown>> | undefined;
    for (const c of comments ?? []) {
      count++;
      const ts = c.get('ts');
      if (typeof ts === 'number' && ts < since) since = ts;
    }
  });
  return count > 0 ? { count, since: Number.isFinite(since) ? since : 0 } : null;
}

/** Rewrite a held comment's words — a spoken comment grows as its speaker
 *  talks. False when no held comment has that id. */
export function setHeldCommentText(
  doc: Y.Doc,
  threadId: string,
  commentId: string,
  text: string,
  voice?: Comment['voice'],
): boolean {
  const comments = getHeldThreads(doc).get(threadId)?.get('comments') as
    | Y.Array<Y.Map<unknown>>
    | undefined;
  if (!comments) return false;
  for (const c of comments) {
    if (c.get('id') !== commentId) continue;
    doc.transact(() => {
      c.set('text', text);
      if (voice) c.set('voice', voice);
    });
    return true;
  }
  return false;
}

/** Move a held thread's anchor. Null when no held thread has that id. */
export function replaceHeldAnchor(doc: Y.Doc, threadId: string, anchor: Anchor): Thread | null {
  const threadMap = getHeldThreads(doc).get(threadId);
  if (!threadMap) return null;
  doc.transact(() => threadMap.set('anchor', anchor));
  return readThread(threadMap, threadId);
}

function copyComment(c: Y.Map<unknown>): Y.Map<unknown> {
  const out = new Y.Map<unknown>();
  c.forEach((value, key) => out.set(key, value));
  return out;
}

/**
 * Move every held comment into `threads`, in one transaction, and empty the
 * held root. A held reply whose thread has gone becomes a thread of its own
 * at the anchor it was copied with, so no released word is lost.
 *
 * Returns the thread ids written and the number of comments moved.
 */
export function releaseHeld(doc: Y.Doc): { threadIds: string[]; comments: number } {
  const held = getHeldThreads(doc);
  const threads = getThreads(doc);
  const threadIds: string[] = [];
  let moved = 0;
  doc.transact(() => {
    for (const [id, heldMap] of [...held.entries()]) {
      const heldComments = heldMap.get('comments') as Y.Array<Y.Map<unknown>> | undefined;
      const copies = heldComments ? heldComments.toArray().map(copyComment) : [];
      const posted = threads.get(id);
      const postedComments = posted?.get('comments') as Y.Array<Y.Map<unknown>> | undefined;
      if (postedComments) {
        postedComments.push(copies);
        // A person's reply reopens a resolved thread; so does a held one.
        if (posted?.get('status') === 'resolved') setStatus(doc, id, 'open');
      } else {
        const threadMap = new Y.Map<unknown>();
        threadMap.set('anchor', heldMap.get('anchor'));
        threadMap.set('status', 'open');
        threadMap.set('createdBy', heldMap.get('createdBy'));
        threadMap.set('createdAt', heldMap.get('createdAt'));
        const comments = new Y.Array<Y.Map<unknown>>();
        comments.push(copies);
        threadMap.set('comments', comments);
        threads.set(id, threadMap);
      }
      held.delete(id);
      threadIds.push(id);
      moved += copies.length;
    }
  });
  return { threadIds, comments: moved };
}
