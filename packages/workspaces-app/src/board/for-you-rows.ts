/**
 * Home's "For you" tag and reply rows, as the review-items read ships them
 * (`for-you.ts` on the server, the tags design, part 1). The asks come first
 * and are the queue's own rows; these follow them in the same list: tags,
 * then replies, newest first within each.
 *
 * A row leaves on the server's say-so: when its reader opens the thread, or
 * replies. A newer comment brings it back. An open is recorded from a Home
 * row (`markForYouSeen`), a task or goal panel (`board-discussion.ts`) and a
 * doc page's thread panel (`review-chrome.ts`).
 */
import { api, currentWorkspaceId } from '../doc-path.ts';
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

/** Record that this reader opened a thread (`POST home/seen`). Fire and
 *  forget: a mark that fails leaves the row up, which is the safe direction. */
export function markThreadOpened(
  docId: string,
  threadId: string,
  workspaceId?: string,
): Promise<void> {
  // A page on no board (a bare doc) has no For you to clear.
  if (!(workspaceId ?? currentWorkspaceId())) return Promise.resolve();
  return fetch(api('home/seen', workspaceId), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify({ docId, threadId }),
  }).then(
    () => undefined,
    () => undefined,
  );
}

/** Record that this reader opened the row's thread. */
export function markForYouSeen(r: ForYouRow, workspaceId?: string): Promise<void> {
  return markThreadOpened(r.docId, r.threadId, workspaceId);
}

/** How long a thread has to stay open before it counts as opened. */
export const OPEN_MARK_DELAY_MS = 400;

/**
 * One mark per thread OPEN, not per render: `opened` with the thread already
 * open does nothing, and the mark goes out only once the thread has stayed
 * open for `delayMs`, so a selection flicking through threads marks none of
 * the ones it passed. `closed` cancels a mark still waiting.
 */
export function createOpenThreadMarker(
  mark: (docId: string, threadId: string) => void,
  delayMs = OPEN_MARK_DELAY_MS,
): { opened(docId: string, threadId: string): void; closed(): void } {
  let current = '';
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  return {
    opened(docId, threadId) {
      const key = `${docId} ${threadId}`;
      if (key === current) return;
      cancel();
      current = key;
      timer = setTimeout(() => {
        timer = undefined;
        mark(docId, threadId);
      }, delayMs);
    },
    closed() {
      cancel();
      current = '';
    },
  };
}
