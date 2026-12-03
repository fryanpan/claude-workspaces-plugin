import * as Y from 'yjs';
import { readAddressedTo, waitingOnOf } from './addressed-to.ts';
import { readPageEdits, readSuggestionField } from './page-edits.ts';
import type { ReviewPayload } from './review-item-types.ts';
import { readReviewPayload } from './review-item-wire.ts';
import { readStoredSummary } from './thread-summary.ts';
import {
  type Anchor,
  type Comment,
  type CommentEdit,
  type DocMeta,
  type StoredSummary,
  type Thread,
  type ThreadStatus,
  type User,
  type WriteVia,
  readWriteVia,
} from './types.ts';
import { type VoiceNote, readVoiceNote } from './voice-feedback.ts';

/**
 * Yjs doc shape:
 *   meta       Y.Map<string, DocMeta fields>         — docId, type, sourceUrl, title, createdAt
 *   content    Y.Text                                 — markdown content (surface 1)
 *   threads    Y.Map<threadId, Y.Map {
 *                anchor: JSON Anchor (an element's is refreshed — anchor/refresh.ts)
 *                firstAnchor?: the anchor as first made, once it was refreshed
 *                status: 'open' | 'resolved'
 *                createdBy: User
 *                createdAt: number
 *                comments: Y.Array<Y.Map { id, author, text, ts }>
 *              }>
 */

export const YKey = {
  meta: 'meta',
  content: 'content',
  threads: 'threads',
  /** A commenter's comments, waiting for an editor to release them
   *  (`held-threads.ts`). Nothing that serves agents reads this root. */
  heldThreads: 'heldThreads',
} as const;

export function getMeta(doc: Y.Doc): Y.Map<unknown> {
  return doc.getMap(YKey.meta);
}

export function getContent(doc: Y.Doc): Y.Text {
  return doc.getText(YKey.content);
}

export function getThreads(doc: Y.Doc): Y.Map<Y.Map<unknown>> {
  return doc.getMap(YKey.threads) as Y.Map<Y.Map<unknown>>;
}

export function readDocMeta(doc: Y.Doc): DocMeta {
  const m = getMeta(doc);
  const docId = (m.get('docId') as string) ?? '';
  const type = (m.get('type') as DocMeta['type']) ?? 'markdown';
  const createdAt = (m.get('createdAt') as number) ?? Date.now();
  const alias = m.get('alias') as string | undefined;
  const sourceUrl = m.get('sourceUrl') as string | undefined;
  const title = m.get('title') as string | undefined;
  const setId = m.get('setId') as string | undefined;
  const owner = m.get('owner') as string | undefined;
  const workspaceId = m.get('workspaceId') as string | undefined;
  const relPath = m.get('relPath') as string | undefined;
  const workspaceRoot = m.get('workspaceRoot') as string | undefined;
  const producedBy = m.get('producedBy') as DocMeta['producedBy'] | undefined;
  const diffBase = m.get('diffBase') as string | undefined;
  const diffTarget = m.get('diffTarget') as string | undefined;
  const diffStatus = m.get('diffStatus') as DocMeta['diffStatus'] | undefined;
  const diffOldPath = m.get('diffOldPath') as string | undefined;
  const diffAdditions = m.get('diffAdditions') as number | undefined;
  const diffDeletions = m.get('diffDeletions') as number | undefined;
  const diffWhitespaceOnly = m.get('diffWhitespaceOnly') as boolean | undefined;
  const diffGroup = m.get('diffGroup') as string | undefined;
  const diffGroupRank = m.get('diffGroupRank') as number | undefined;
  const diffGroupDetails = m.get('diffGroupDetails') as string | undefined;
  const huddle = m.get('huddle') as boolean | undefined;
  const huddleKind = m.get('huddleKind') as DocMeta['huddleKind'] | undefined;
  const titleSource = m.get('titleSource') as DocMeta['titleSource'] | undefined;
  const planState = m.get('planState') as DocMeta['planState'] | undefined;
  const planApprovedBy = m.get('planApprovedBy') as string | undefined;
  const planApprovedAt = m.get('planApprovedAt') as number | undefined;
  const planRequestedAt = m.get('planRequestedAt') as number | undefined;
  const planRequestedBy = m.get('planRequestedBy') as string | undefined;
  const reviewRequestedAt = m.get('reviewRequestedAt') as number | undefined;
  const reviewRequestedBy = m.get('reviewRequestedBy') as string | undefined;
  const reviewThreadId = m.get('reviewThreadId') as string | undefined;
  const contentRevision = m.get('contentRevision') as number | undefined;
  return {
    docId,
    type,
    createdAt,
    alias,
    sourceUrl,
    title,
    setId,
    owner,
    workspaceId,
    relPath,
    workspaceRoot,
    producedBy,
    diffBase,
    diffTarget,
    diffStatus,
    diffOldPath,
    diffAdditions,
    diffDeletions,
    diffWhitespaceOnly,
    diffGroup,
    diffGroupRank,
    diffGroupDetails,
    huddle,
    huddleKind,
    titleSource,
    planState,
    planApprovedBy,
    planApprovedAt,
    planRequestedAt,
    planRequestedBy,
    reviewRequestedAt,
    reviewRequestedBy,
    reviewThreadId,
    contentRevision,
  };
}

export function initDocMeta(doc: Y.Doc, meta: DocMeta): void {
  const m = getMeta(doc);
  doc.transact(() => {
    if (!m.has('docId')) m.set('docId', meta.docId);
    if (!m.has('type')) m.set('type', meta.type);
    if (!m.has('createdAt')) m.set('createdAt', meta.createdAt);
    // sourceUrl / owner / workspaceRoot / producedBy are deliberately NOT
    // written here. They describe the host machine rather than the document,
    // nothing on the client reads their values, and the Yjs doc is handed
    // whole to every connected client — share visitors included — so a key in
    // this map is a key the person holding a share link can read. The server
    // keeps them in a sidecar instead (server/src/private-meta.ts).
    if (meta.title !== undefined) m.set('title', meta.title);
    // `!m.has` rather than an unconditional set, matching the other
    // create-time keys — and load-bearing here rather than stylistic, because
    // it is what makes the alias unwritable a second time even from inside
    // the server.
    if (meta.alias !== undefined && !m.has('alias')) m.set('alias', meta.alias);
    if (meta.setId !== undefined) m.set('setId', meta.setId);
    if (meta.workspaceId !== undefined && !m.has('workspaceId'))
      m.set('workspaceId', meta.workspaceId);
    if (meta.relPath !== undefined && !m.has('relPath')) m.set('relPath', meta.relPath);
    if (meta.diffBase !== undefined && !m.has('diffBase')) m.set('diffBase', meta.diffBase);
    if (meta.diffTarget !== undefined && !m.has('diffTarget')) m.set('diffTarget', meta.diffTarget);
    if (meta.diffStatus !== undefined && !m.has('diffStatus')) m.set('diffStatus', meta.diffStatus);
    if (meta.diffOldPath !== undefined && !m.has('diffOldPath'))
      m.set('diffOldPath', meta.diffOldPath);
    if (meta.diffAdditions !== undefined && !m.has('diffAdditions'))
      m.set('diffAdditions', meta.diffAdditions);
    if (meta.diffDeletions !== undefined && !m.has('diffDeletions'))
      m.set('diffDeletions', meta.diffDeletions);
    if (meta.diffWhitespaceOnly !== undefined && !m.has('diffWhitespaceOnly'))
      m.set('diffWhitespaceOnly', meta.diffWhitespaceOnly);
    if (meta.huddle !== undefined && !m.has('huddle')) m.set('huddle', meta.huddle);
    if (meta.huddleKind !== undefined && !m.has('huddleKind')) m.set('huddleKind', meta.huddleKind);
    if (meta.titleSource !== undefined) m.set('titleSource', meta.titleSource);
    if (meta.diffGroup !== undefined && !m.has('diffGroup')) m.set('diffGroup', meta.diffGroup);
    if (meta.diffGroupRank !== undefined && !m.has('diffGroupRank'))
      m.set('diffGroupRank', meta.diffGroupRank);
    if (meta.diffGroupDetails !== undefined && !m.has('diffGroupDetails'))
      m.set('diffGroupDetails', meta.diffGroupDetails);
  });
}

/**
 * A comment's edit trail, read as defensively as `review` beside it: this map
 * is written by whatever peer made the edit, so a malformed entry degrades to
 * "no trail" rather than reaching a renderer. An empty trail reads as absent,
 * which keeps an unedited comment's shape exactly what it always was.
 */
function readCommentEdits(raw: unknown): CommentEdit[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const edits: CommentEdit[] = [];
  for (const e of raw) {
    if (!e || typeof e !== 'object') continue;
    const { text, at, by, reason } = e as Record<string, unknown>;
    if (typeof text !== 'string' || typeof at !== 'number' || typeof by !== 'string') continue;
    edits.push({ text, at, by, ...(typeof reason === 'string' ? { reason } : {}) });
  }
  return edits.length > 0 ? edits : undefined;
}

export function readThread(threadMap: Y.Map<unknown>, threadId: string): Thread | null {
  const anchor = threadMap.get('anchor') as Anchor | undefined;
  const status = threadMap.get('status') as ThreadStatus | undefined;
  const createdBy = threadMap.get('createdBy') as User | undefined;
  const createdAt = threadMap.get('createdAt') as number | undefined;
  const summary = readStoredSummary(threadMap.get('summary'));
  const commentsArr = threadMap.get('comments') as Y.Array<Y.Map<unknown>> | undefined;
  if (!anchor || !status || !createdBy || createdAt === undefined) return null;

  const comments: Comment[] = [];
  if (commentsArr) {
    for (const c of commentsArr) {
      const id = c.get('id') as string | undefined;
      const author = c.get('author') as User | undefined;
      const text = c.get('text') as string | undefined;
      const ts = c.get('ts') as number | undefined;
      if (id && author && text !== undefined && ts !== undefined) {
        // Read defensively, exactly as `summary` is: this map is written by
        // whatever peer posted the comment and no peer's write is
        // authoritative, so a malformed payload must degrade to "an ordinary
        // comment" rather than reach a renderer.
        const review = readReviewPayload(c.get('review'));
        const edits = readCommentEdits(c.get('edits'));
        const voice = readVoiceNote(c.get('voice'));
        const pageEdits = readPageEdits(c.get('pageEdits'));
        const via = readWriteVia(c.get('via'));
        // Written by the server alone, and read as defensively as everything
        // else on this map: a non-number degrades to "not delivered yet",
        // which is the state a renderer can always draw.
        const deliveredRaw = c.get('deliveredAt');
        const deliveredAt = typeof deliveredRaw === 'number' ? deliveredRaw : undefined;
        const addressedTo = readAddressedTo(c.get('addressedTo'));
        comments.push({
          id,
          author,
          text,
          ts,
          ...(via ? { via } : {}),
          ...(deliveredAt !== undefined ? { deliveredAt } : {}),
          ...(addressedTo ? { addressedTo } : {}),
          ...(voice ? { voice } : {}),
          ...(pageEdits ? { pageEdits } : {}),
          ...readSuggestionField(c.get('pageSuggestion')),
          ...(review ? { review } : {}),
          ...(edits ? { edits } : {}),
        });
      }
    }
  }

  const statusVia = readWriteVia(threadMap.get('statusVia'));
  const waitingOn = waitingOnOf(status, comments);
  const lastActivity =
    comments.length > 0 ? (comments[comments.length - 1]?.ts ?? createdAt) : createdAt;

  return {
    id: threadId,
    status,
    anchor,
    createdBy,
    commentCount: comments.length,
    lastActivity,
    comments,
    // Only a well-formed summary is surfaced — `readStoredSummary` checks
    // every field, including `discussion`. This value is synced to every peer
    // and no peer's write is authoritative, so a partial or mistyped object
    // must not be able to reach `threadLines`.
    ...(summary ? { summary } : {}),
    ...(statusVia ? { statusVia } : {}),
    ...(waitingOn ? { waitingOn } : {}),
  };
}

export function listThreads(doc: Y.Doc): Thread[] {
  const out: Thread[] = [];
  const threads = getThreads(doc);
  threads.forEach((threadMap, id) => {
    const t = readThread(threadMap, id);
    if (t) out.push(t);
  });
  return out;
}

export interface CreateThreadArgs {
  threadId: string;
  anchor: Anchor;
  createdBy: User;
  /** `pageEdits` and `pageSuggestion` are the page's words — see `page-edits.ts`. */
  firstComment: Pick<
    Comment,
    'id' | 'text' | 'review' | 'voice' | 'pageEdits' | 'pageSuggestion' | 'via' | 'addressedTo'
  >;
}

const EXTRAS = ['review', 'voice', 'pageEdits', 'pageSuggestion', 'via', 'addressedTo'] as const;

export function createThread(doc: Y.Doc, args: CreateThreadArgs): Thread {
  const threads = getThreads(doc);
  const now = Date.now();
  const threadMap = new Y.Map<unknown>();
  const comments = new Y.Array<Y.Map<unknown>>();
  const firstCommentMap = new Y.Map<unknown>();

  doc.transact(() => {
    firstCommentMap.set('id', args.firstComment.id);
    firstCommentMap.set('author', args.createdBy);
    firstCommentMap.set('text', args.firstComment.text);
    firstCommentMap.set('ts', now);
    for (const k of EXTRAS) {
      if (args.firstComment[k]) firstCommentMap.set(k, args.firstComment[k]);
    }
    comments.push([firstCommentMap]);

    threadMap.set('anchor', args.anchor);
    threadMap.set('status', 'open');
    threadMap.set('createdBy', args.createdBy);
    threadMap.set('createdAt', now);
    threadMap.set('comments', comments);

    threads.set(args.threadId, threadMap);
  });

  const t = readThread(threadMap, args.threadId);
  if (!t) throw new Error('thread creation failed');
  return t;
}

export function postReply(
  doc: Y.Doc,
  threadId: string,
  reply: Pick<Comment, 'id' | 'author' | 'text' | 'review' | 'via' | 'addressedTo'>,
): Comment | null {
  const threads = getThreads(doc);
  const threadMap = threads.get(threadId);
  if (!threadMap) return null;
  const comments = threadMap.get('comments') as Y.Array<Y.Map<unknown>> | undefined;
  if (!comments) return null;
  const now = Date.now();
  const cm = new Y.Map<unknown>();
  doc.transact(() => {
    cm.set('id', reply.id);
    cm.set('author', reply.author);
    cm.set('text', reply.text);
    cm.set('ts', now);
    for (const k of ['review', 'via', 'addressedTo'] as const) if (reply[k]) cm.set(k, reply[k]);
    comments.push([cm]);
  });
  return { ...reply, ts: now };
}

/**
 * Replace the review payload on an existing comment.
 *
 * The one mutation a review item takes after it is written: stamping the
 * answer — `answeredAt` on every answer, plus `answeredWith` when the words
 * came from tapping an option. Written as a whole-value `set` on the same
 * ydoc the browsers hold, so the card the person just answered updates from
 * the sync rather than from a refetch.
 *
 * Returns false when the comment has gone, which is a normal race rather
 * than an error.
 */
export function setCommentReview(
  doc: Y.Doc,
  threadId: string,
  commentId: string,
  review: ReviewPayload,
): boolean {
  const threadMap = getThreads(doc).get(threadId);
  const comments = threadMap?.get('comments') as Y.Array<Y.Map<unknown>> | undefined;
  if (!comments) return false;
  for (const c of comments) {
    if (c.get('id') !== commentId) continue;
    doc.transact(() => c.set('review', review));
    return true;
  }
  return false;
}

/**
 * Replace a comment's words, keeping what it said before.
 *
 * The one operation that changes a posted comment's text. It pushes the
 * current text onto the comment's `edits` trail in the SAME transaction that
 * writes the new words, so there is no instant in which the old version is
 * not recorded somewhere — the never-hard-delete rule applied to the one
 * field that had no undo.
 *
 * Nothing else about the comment moves: not `ts`, not `author`, not a review
 * payload riding on it. An edit is a correction to what a comment SAYS, and
 * every question of who asked and when is answered by fields this does not
 * touch.
 *
 * Returns false when the comment has gone between the caller's read and this
 * write — a race, not an error the caller caused.
 */
export function setCommentText(
  doc: Y.Doc,
  threadId: string,
  commentId: string,
  text: string,
  by: { name: string; at: number; reason?: string },
  /** A spoken comment's note, replaced along with the words it grew with. */
  voice?: VoiceNote,
): boolean {
  const threadMap = getThreads(doc).get(threadId);
  const comments = threadMap?.get('comments') as Y.Array<Y.Map<unknown>> | undefined;
  if (!comments) return false;
  for (const c of comments) {
    if (c.get('id') !== commentId) continue;
    const previous = c.get('text');
    if (typeof previous !== 'string') return false;
    if (previous === text) {
      // Only the note moved (a longer clip, more raw words): no correction
      // happened, so no trail entry says one did.
      if (voice) c.set('voice', voice);
      return true;
    }
    const trail = readCommentEdits(c.get('edits')) ?? [];
    doc.transact(() => {
      c.set('edits', [
        ...trail,
        {
          text: previous,
          at: by.at,
          by: by.name,
          ...(by.reason !== undefined ? { reason: by.reason } : {}),
        },
      ]);
      c.set('text', text);
      if (voice) c.set('voice', voice);
    });
    return true;
  }
  return false;
}

/**
 * Store a generated summary on a thread.
 *
 * Written as ONE transaction on the same ydoc the browsers are synced to, so
 * the new lines reach every open card the moment they land — no reload, no
 * refetch. Returns null when the thread has gone (deleted mid-flight), which
 * is a normal race, not an error.
 */
export function setThreadSummary(
  doc: Y.Doc,
  threadId: string,
  summary: StoredSummary,
): Thread | null {
  const threads = getThreads(doc);
  const threadMap = threads.get(threadId);
  if (!threadMap) return null;
  doc.transact(() => {
    threadMap.set('summary', summary);
  });
  return readThread(threadMap, threadId);
}

export function setStatus(
  doc: Y.Doc,
  threadId: string,
  status: ThreadStatus,
  via?: WriteVia,
): Thread | null {
  const threads = getThreads(doc);
  const threadMap = threads.get(threadId);
  if (!threadMap) return null;
  doc.transact(() => {
    threadMap.set('status', status);
    // The mark describes the status standing NOW, so a later change that was
    // not relayed from a mock takes it away rather than inheriting it.
    if (via) threadMap.set('statusVia', via);
    else if (threadMap.has('statusVia')) threadMap.delete('statusVia');
    threadMap.delete('progress'); // an agent's mark ends with the status it was on
  });
  return readThread(threadMap, threadId);
}

/** Replace anchor (used when re-anchoring an orphaned thread). */
export function replaceAnchor(doc: Y.Doc, threadId: string, anchor: Anchor): Thread | null {
  const threads = getThreads(doc);
  const threadMap = threads.get(threadId);
  if (!threadMap) return null;
  doc.transact(() => threadMap.set('anchor', anchor));
  return readThread(threadMap, threadId);
}

/** Used by anchor resolution to mark a thread orphaned without losing its anchor context. */
export function markOrphan(doc: Y.Doc, threadId: string): Thread | null {
  const threads = getThreads(doc);
  const threadMap = threads.get(threadId);
  if (!threadMap) return null;
  const current = threadMap.get('anchor') as Anchor | undefined;
  // A subject anchor points at the thing the thread is ON, which cannot stop
  // existing while the thread does — so there is nothing to lose and nothing
  // to recover. Orphaning one would only hide it from the surfaces that show
  // anchored comments.
  if (
    !current ||
    current.kind === 'orphan' ||
    current.kind === 'subject' ||
    current.kind === 'review-item'
  ) {
    return readThread(threadMap, threadId);
  }
  const orphan: Anchor = { kind: 'orphan', original: current, lastSeenAt: Date.now() };
  doc.transact(() => threadMap.set('anchor', orphan));
  return readThread(threadMap, threadId);
}
