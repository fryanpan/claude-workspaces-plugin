/**
 * Home's "For you" tag and reply rows, as the review-items read ships them
 * (`for-you.ts` on the server, the tags design, part 1). The asks come first
 * and are the queue's own rows; these follow them in the same list: tags,
 * then replies, newest first within each.
 *
 * A row leaves on the server's say-so: when its reader opens the thread,
 * which `markForYouSeen` records, or replies. A newer comment brings it back.
 */
import { api } from '../doc-path.ts';
import type { ReviewItem } from './board-review-model.ts';

export interface ForYouRow {
  kind: 'tag' | 'reply';
  docId: string;
  threadId: string;
  commentId: string;
  where: string;
  taskId?: string;
  goal?: true;
  by: string;
  at: number;
  text: string;
  team?: true;
  /** A tag already opened, back for the newer comment this row cites. */
  followUp?: true;
}

/** Stable across re-fetches, and never equal to a queue row's key. */
export const forYouRowKey = (r: ForYouRow): string => `for-you:${r.docId} ${r.threadId}`;

/** Read the rows off a review-items payload; anything malformed is dropped. */
export function readForYouRows(raw: unknown): ForYouRow[] {
  const rows = (raw as { rows?: unknown } | null | undefined)?.rows;
  if (!Array.isArray(rows)) return [];
  return rows.filter(
    (r): r is ForYouRow =>
      typeof r === 'object' &&
      r !== null &&
      (r.kind === 'tag' || r.kind === 'reply') &&
      typeof r.docId === 'string' &&
      typeof r.threadId === 'string' &&
      typeof r.text === 'string' &&
      typeof r.by === 'string' &&
      typeof r.at === 'number',
  );
}

/**
 * The row as a queue item, so it opens through the one opener every Home row
 * uses: a task's discussion at that thread, a goal's panel at it, or the doc
 * anchored on it.
 */
export function forYouAsItem(r: ForYouRow, workspaceId?: string): ReviewItem {
  const kind = r.taskId ? (r.goal ? 'goal-thread' : 'task-thread') : 'doc-thread';
  return {
    key: forYouRowKey(r),
    kind,
    title: r.where,
    ask: r.text,
    why: '',
    since: r.at,
    thread: {
      kind,
      docId: r.docId,
      threadId: r.threadId,
      commentId: r.commentId,
      ...(r.taskId ? { taskId: r.taskId } : {}),
      ...(workspaceId ? { workspaceId } : {}),
      title: r.where,
      ask: r.text,
      askedBy: r.by,
      since: r.at,
    },
  };
}

/** Record that this reader opened the row's thread. Fire and forget: a mark
 *  that fails leaves the row up, which is the safe direction. */
export function markForYouSeen(r: ForYouRow, workspaceId?: string): Promise<void> {
  return fetch(api('home/seen', workspaceId), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify({ docId: r.docId, threadId: r.threadId }),
  }).then(
    () => undefined,
    () => undefined,
  );
}
