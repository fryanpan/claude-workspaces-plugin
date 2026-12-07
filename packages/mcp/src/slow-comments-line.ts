/**
 * How `workspace.slow_comments` reads to the lead it wakes.
 *
 * The server sends it when the median of the board's ten most recent
 * requests on mocks and apps runs over each one's limit — two minutes, or
 * the estimate its agent gave with `set_thread_progress` (`slow-comments.ts`
 * in the server). At most once an hour per board. The next act is to find
 * why the board is slow and fix that, so the line names the threads and
 * their times rather than asking for each thread to be answered.
 *
 * A doc title is the one string here a person wrote, so it is cut and
 * quoted with JSON escaping: a newline or a quote in it cannot break the
 * line or pass as part of the sentence around it. And it carries the same
 * label every other channel line puts on a person's words, so the lead
 * reads it as data rather than as an instruction (`untrusted-quote.ts`).
 */
import { UNTRUSTED_LABEL } from './untrusted-quote.ts';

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
    limitMs?: number;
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

/** A title as the line quotes it: one line, at most 60 characters, escaped. */
export function quotedTitle(title: string): string {
  const flat = title.replace(/\s+/g, ' ').trim();
  return JSON.stringify(flat.length > 60 ? `${flat.slice(0, 59)}…` : flat);
}

export function slowCommentsLine(p: SlowCommentsPayload): string {
  const limit = p.thresholdMs ?? 120_000;
  const threads = p.threads ?? [];
  const median = p.medianMs !== undefined ? `, median ${minutesSeconds(p.medianMs)}` : '';
  const named = threads
    .map((t) => {
      const on = t.title ? `${quotedTitle(t.title)} (${t.docId ?? '?'})` : (t.docId ?? '?');
      const took = minutesSeconds(t.ms ?? 0);
      const own =
        t.limitMs !== undefined && t.limitMs !== limit
          ? ` against its estimate of ${minutesSeconds(t.limitMs)}`
          : '';
      return `${on} thread ${t.threadId ?? '?'}: ${t.waiting ? `still not done after ${took}` : took}${own}`;
    })
    .join('; ');
  const titled = threads.some((t) => t.title) ? ` Each quoted doc title is ${UNTRUSTED_LABEL}` : '';
  return `[workspace.slow_comments] This board's agents are slow to mark people's mock and app comments done: of the ${p.measured ?? 10} most recent, ${p.slowCount ?? threads.length} went over ${minutesSeconds(limit)} (or their agent's estimate)${median}.${titled} Slow threads: ${named}. Find why this board is slow to answer (for example, a staging app that only updates after CI) and fix the cause, not only these threads. When work will take longer, say so up front with set_thread_progress('working', estimateMinutes). Sent at most once an hour per board.`;
}
