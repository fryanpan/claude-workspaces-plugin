/**
 * How `workspace.slow_comments` reads to the lead it wakes.
 *
 * The server sends it when people's comments on this board's mocks and apps
 * keep taking over two minutes to be marked done (`slow-comments.ts` in the
 * server): three or more in the past hour, or a median of the latest five
 * over two minutes. At most once an hour per board. The next act is to find
 * why the board is slow and fix that, so the line names the threads and
 * their times rather than asking for each thread to be answered.
 */

/** The fields this line reads off the frame. */
export interface SlowCommentsPayload {
  medianMs?: number;
  measured?: number;
  slowCount?: number;
  thresholdMs?: number;
  threads?: Array<{
    docId?: string;
    threadId?: string;
    title?: string;
    ms?: number;
    waiting?: boolean;
  }>;
}

/** `3m 05s`; under a minute, `45s`. */
export function minutesSeconds(ms: number): string {
  const total = Math.round(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m > 0 ? `${m}m ${String(s).padStart(2, '0')}s` : `${s}s`;
}

export function slowCommentsLine(p: SlowCommentsPayload): string {
  const limit = minutesSeconds(p.thresholdMs ?? 120_000);
  const threads = p.threads ?? [];
  const count = p.slowCount ?? threads.length;
  const median =
    p.medianMs !== undefined ? `; median of the latest 5: ${minutesSeconds(p.medianMs)}` : '';
  const named = threads
    .map((t) => {
      const on = t.title ? `"${t.title}" (${t.docId ?? '?'})` : (t.docId ?? '?');
      const took = minutesSeconds(t.ms ?? 0);
      return `${on} thread ${t.threadId ?? '?'}: ${t.waiting ? `still not done after ${took}` : took}`;
    })
    .join('; ');
  const more = count > threads.length ? ` (and ${count - threads.length} more)` : '';
  return `[workspace.slow_comments] People's comments on this board's mocks and apps are taking over ${limit} to be marked done: ${count} of ${p.measured ?? count} in the past hour${median}. Slow threads: ${named}${more}. Find why this board is slow to answer (for example, a staging app that only updates after CI) and fix the cause, not only these threads. Sent at most once an hour per board.`;
}
