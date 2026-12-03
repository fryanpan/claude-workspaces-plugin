/**
 * How a PERSON's page draws a commenter's held comments beside the posted
 * threads (`held-threads.ts` holds them; agents never read them).
 *
 * Kept apart from `held-threads.ts` because it touches no Y type: the
 * widget's off-budget chunk (`packages/widget/src/widget-held.ts`) reads the
 * held root as plain JSON and merges it here, and importing the module that
 * WRITES the root would carry a second copy of yjs onto every host page.
 */
import type { Thread } from './types.ts';

/** A held thread, and whether it is replies to a posted thread. */
export interface HeldThread extends Thread {
  replyTo: boolean;
}

/** The thread id a Home row about a doc's held comments carries: no thread
 *  holds them yet, so the row opens the doc rather than a thread. */
export const HELD_ROW_THREAD = 'held';

/**
 * The page-only stream frame that says a doc on a board gained a held
 * comment, so an open Home re-reads its review rows. It names the doc and
 * nothing more — never the words — and is sent with `skipAgentStreams`.
 */
export const COMMENTS_HELD_EVENT = 'comments.held';

/** What a held comment says about itself on every surface that draws it.
 *  One steady plain label: no badge, nothing that moves. */
export const HELD_LABEL = 'Waiting for an editor';

/**
 * Every thread a person's page draws: the posted ones, with each held
 * comment marked `held` and a held reply folded into the posted thread it
 * answers (its count and clock follow). A held new thread, or a held reply
 * whose thread has gone, is a thread of its own. Never for an agent's read.
 */
export function withHeld(threads: Thread[], held: HeldThread[]): Thread[] {
  const out = [...threads];
  for (const { replyTo, ...h } of held) {
    const comments = h.comments.map((c) => ({ ...c, held: true as const }));
    const i = replyTo ? out.findIndex((t) => t.id === h.id) : -1;
    const posted = out[i];
    if (posted) {
      const all = [...posted.comments, ...comments];
      out[i] = {
        ...posted,
        comments: all,
        commentCount: all.length,
        lastActivity: Math.max(posted.lastActivity, h.lastActivity),
      };
    } else out.push({ ...h, comments, commentCount: comments.length });
  }
  return out;
}
