/**
 * What a tool that changes one thread answers with: the thread's id and
 * state, and the ids of what changed, never the thread itself.
 *
 * The routes answer with the whole thread because the pages render it. An
 * agent already holds the thread it is replying on, so each call put another
 * copy of every comment in its context: about 34,000 characters a call on one
 * long review thread, three calls per comment answered. `get_thread` is the
 * call that reads a thread.
 */

interface ThreadLike {
  id?: unknown;
  status?: unknown;
  progress?: { state?: unknown };
  comments?: Array<{ id?: unknown; text?: unknown }>;
}

/**
 * The route's answer with `thread` replaced by `threadId`, `status`,
 * `progress` (when the thread carries a mark) and `commentCount`, so an agent
 * can see that comments arrived it has not read. Every other field the route
 * sent (a link, a review item's id, a hold) passes through.
 *
 * `postedText` names the comment this call wrote: the newest one with those
 * words, reported as `commentId`. An answer with no thread is returned as it
 * came.
 */
export function threadChange(answer: unknown, postedText?: string): unknown {
  if (typeof answer !== 'object' || answer === null) return answer;
  const { thread, ...rest } = answer as { thread?: unknown } & Record<string, unknown>;
  if (typeof thread !== 'object' || thread === null) return answer;
  const t = thread as ThreadLike;
  const comments = Array.isArray(t.comments) ? t.comments : undefined;
  const posted =
    postedText === undefined ? undefined : comments?.filter((c) => c.text === postedText).at(-1);
  return {
    threadId: t.id,
    status: t.status,
    ...(t.progress?.state !== undefined ? { progress: t.progress.state } : {}),
    ...(comments ? { commentCount: comments.length } : {}),
    ...(posted?.id !== undefined ? { commentId: posted.id } : {}),
    ...rest,
  };
}
