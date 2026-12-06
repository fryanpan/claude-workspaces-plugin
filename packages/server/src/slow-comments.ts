/**
 * A board whose agents regularly take more than two minutes to handle a
 * person's comment on a mock or an app, told to its lead once.
 *
 * The goal is the owner's: a comment left on a mockup or an app is handled
 * within two minutes, on any board. On 6 December a one-line title change
 * took 29 minutes because the board's staging app was pinned to merged main,
 * so every tweak waited on CI. Each thread was answered in the end; nothing
 * on the board noticed that every one of them was slow.
 *
 * WHAT IS MEASURED. For each comment a PERSON posts on a `mockup` or `app`
 * doc — a new thread or a reply — the time from the comment to the first of
 * two things on its thread: an agent's `done` mark (`set_thread_progress`),
 * or the thread being resolved. Agents' comments and comments on every other
 * doc kind are not measured. A comment with neither yet is measured up to
 * now, so one still waiting past two minutes is already slow and the wake
 * does not wait for it to finish.
 *
 * WHEN THE LEAD IS WOKEN. Over the comments posted on a board in the past
 * hour: three or more took over two minutes, or the median of the latest
 * five is over two minutes. Then one `workspace.slow_comments` frame goes to
 * the board's lead, naming the slow threads and their times and asking it
 * to find the cause and fix it. At most one per board per hour; since the
 * window is also an hour, a repeat can only be about comments posted after
 * the last wake.
 *
 * Both rules are kept because both were asked for, but over one window the
 * count rule always fires first: a median of five over two minutes means at
 * least three of them were. So a frame's `rule` reads `count` in practice,
 * and the median rides along as a figure for the lead.
 *
 * THE CLOCK. Evaluated when a measured comment arrives, when one is marked
 * done or resolved, and on the stall loop's tick (`stall-nudge.ts`, every ten
 * minutes) — which is what catches comments that nobody touches at all. No
 * timer of its own.
 *
 * THE STATE is in memory. A restart forgets the last hour's comments and the
 * last wake, so the worst case is a second wake after a deploy, and only if
 * new comments are slow again.
 *
 * It is a DELIVERY, like the stall wake: addressed with `sendToAgent`, never
 * a store event. It carries words and has no actor, so the MCP child renders
 * it (`slow-comments-line.ts`) and never drops it as self-authored.
 */
import type { WebhookPayload } from '@claude-workspaces/core';
import { classifyActor } from './actor-identity.ts';

/** The addressed frame's event name, on the board's `ws~` channel. */
export const SLOW_COMMENTS_EVENT = 'workspace.slow_comments';
/** A comment is slow when handling it took longer than this. */
export const SLOW_COMMENT_MS = 2 * 60_000;
/** Only comments posted inside this window are judged. */
export const SLOW_WINDOW_MS = 60 * 60_000;
/** At most one wake per board inside this window. */
export const SLOW_WAKE_REPEAT_MS = 60 * 60_000;
/** The median rule reads this many of the latest comments. */
export const MEDIAN_OF = 5;
/** The count rule fires at this many slow comments. */
export const SLOW_COUNT = 3;
/** How many slow threads one frame names. */
export const FRAME_THREAD_CAP = 10;
/** A bound on what one board keeps, far above any real hour. */
const BOARD_CAP = 500;

/** Doc kinds whose comments are measured. */
const MEASURED_TYPES = new Set(['mockup', 'app']);

/** One person's comment on a mock or app, as this module remembers it. */
export interface MeasuredComment {
  docId: string;
  threadId: string;
  commentId: string;
  title?: string;
  postedAt: number;
  /** When its thread was marked done or resolved; unset while waiting. */
  handledAt?: number;
}

/** A slow comment as the frame names it. */
export interface SlowThread {
  docId: string;
  threadId: string;
  title?: string;
  postedAt: number;
  /** How long it took, or has waited so far when `waiting`. */
  ms: number;
  waiting: boolean;
}

export interface SlowFinding {
  /** Which rule fired: three slow comments, or a slow median of five. */
  rule: 'count' | 'median';
  /** The median of the latest five, when there were five. */
  medianMs?: number;
  /** How many comments the past hour held. */
  measured: number;
  /** Every slow comment in the window, slowest first. */
  slow: SlowThread[];
}

export interface SlowCommentsFrame {
  event: typeof SLOW_COMMENTS_EVENT;
  workspaceId: string;
  rule: SlowFinding['rule'];
  medianMs?: number;
  measured: number;
  slowCount: number;
  /** The slowest `FRAME_THREAD_CAP` of them. */
  threads: SlowThread[];
  thresholdMs: number;
  windowMs: number;
  ts: number;
}

/** How long a comment took, or has waited so far. */
function elapsed(c: MeasuredComment, now: number): number {
  return (c.handledAt ?? now) - c.postedAt;
}

/**
 * The decision, pure. Null when the board is within its two minutes.
 */
export function slowFinding(comments: readonly MeasuredComment[], now: number): SlowFinding | null {
  const inWindow = comments.filter((c) => c.postedAt > now - SLOW_WINDOW_MS && c.postedAt <= now);
  const slow: SlowThread[] = inWindow
    .filter((c) => elapsed(c, now) > SLOW_COMMENT_MS)
    .map((c) => ({
      docId: c.docId,
      threadId: c.threadId,
      ...(c.title !== undefined ? { title: c.title } : {}),
      postedAt: c.postedAt,
      ms: elapsed(c, now),
      waiting: c.handledAt === undefined,
    }))
    .sort((a, b) => b.ms - a.ms);
  const latest = [...inWindow].sort((a, b) => b.postedAt - a.postedAt).slice(0, MEDIAN_OF);
  const medianMs =
    latest.length === MEDIAN_OF
      ? latest.map((c) => elapsed(c, now)).sort((a, b) => a - b)[Math.floor(MEDIAN_OF / 2)]
      : undefined;
  const base = {
    ...(medianMs !== undefined ? { medianMs } : {}),
    measured: inWindow.length,
    slow,
  };
  if (slow.length >= SLOW_COUNT) return { rule: 'count', ...base };
  if (medianMs !== undefined && medianMs > SLOW_COMMENT_MS) return { rule: 'median', ...base };
  return null;
}

export interface SlowCommentDeps {
  now: () => number;
  /** Every board a doc hangs on (`board-membership.ts`). */
  boardsForDoc: (docId: string) => Iterable<string>;
  /** The board's lead agent id, or undefined when the seat is empty. */
  leadOf: (workspaceId: string) => string | undefined;
  /** Does that agent hold a stream on that board now? Asked before sending,
   *  because `sendToAgent` buffers a frame for replay even when nobody is
   *  listening, and a lead tried on every event would be replayed several. */
  canReach: (workspaceId: string, agentId: string) => boolean;
  /** Addressed delivery; returns how many streams took the frame. */
  send: (workspaceId: string, agentId: string, frame: SlowCommentsFrame) => number;
  log?: (line: string) => void;
}

export class SlowCommentWatch {
  private readonly byBoard = new Map<string, MeasuredComment[]>();
  private readonly wokenAt = new Map<string, number>();

  constructor(private readonly deps: SlowCommentDeps) {}

  /** Every live doc event. Records a person's comment on a mock or app, and
   *  ends the wait of every comment on a thread that is resolved. */
  onDocEvent(docId: string, payload: WebhookPayload): void {
    if (payload.event === 'thread.resolved') {
      this.handled(payload.threadId);
      return;
    }
    if (
      payload.event !== 'comments.released' &&
      payload.event !== 'thread.created' &&
      payload.event !== 'thread.replied'
    ) {
      return;
    }
    if (!MEASURED_TYPES.has(payload.doc?.type)) return;
    const title = payload.docTitle ?? payload.doc.title;
    if (payload.event === 'comments.released') {
      // A commenter's held comments reach agents only now, when an editor
      // releases them (`held-threads.ts`), so the wait starts here. Only a
      // person's comment is ever held; the frame names threads, not
      // comments, so each released thread counts once.
      for (const threadId of payload.threadIds) {
        this.record(docId, threadId, `released-${payload.seq}-${threadId}`, title);
      }
      return;
    }
    // A reply carries its comment; a new thread's first comment is on the
    // thread itself.
    const comment =
      payload.event === 'thread.replied' ? payload.comment : payload.thread?.comments?.[0];
    if (!comment || classifyActor(comment.author) !== 'person') return;
    this.record(docId, payload.threadId, comment.id, title);
  }

  /** A mark on a thread. An AGENT's `done` ends the wait of every comment on
   *  it; a person marking their own thread is not the agent handling it, and
   *  `working` and `open` change nothing. */
  onProgress(threadId: string, state: 'working' | 'done' | 'open', author: unknown): void {
    if (state === 'done' && classifyActor(author) === 'agent') this.handled(threadId);
  }

  /** The stall loop's tick: forget what left the window, judge every board. */
  tick(): void {
    const now = this.deps.now();
    for (const workspaceId of [...this.byBoard.keys()]) {
      if (this.prune(workspaceId, now).length === 0) this.byBoard.delete(workspaceId);
      else this.consider(workspaceId, now);
    }
    for (const [workspaceId, at] of this.wokenAt) {
      if (now - at >= SLOW_WAKE_REPEAT_MS) this.wokenAt.delete(workspaceId);
    }
  }

  /** What one board holds, for a test. */
  measured(workspaceId: string): readonly MeasuredComment[] {
    return this.byBoard.get(workspaceId) ?? [];
  }

  private record(docId: string, threadId: string, commentId: string, title?: string): void {
    const now = this.deps.now();
    const boards = [...this.deps.boardsForDoc(docId)];
    for (const workspaceId of boards) {
      const list = this.prune(workspaceId, now);
      list.push({ docId, threadId, commentId, ...(title ? { title } : {}), postedAt: now });
      if (list.length > BOARD_CAP) list.splice(0, list.length - BOARD_CAP);
      this.byBoard.set(workspaceId, list);
    }
    for (const workspaceId of boards) this.consider(workspaceId, now);
  }

  private handled(threadId: string): void {
    const now = this.deps.now();
    const touched: string[] = [];
    for (const [workspaceId, list] of this.byBoard) {
      let hit = false;
      for (const c of list) {
        if (c.threadId === threadId && c.handledAt === undefined) {
          c.handledAt = now;
          hit = true;
        }
      }
      if (hit) touched.push(workspaceId);
    }
    for (const workspaceId of touched) this.consider(workspaceId, now);
  }

  private prune(workspaceId: string, now: number): MeasuredComment[] {
    const list = (this.byBoard.get(workspaceId) ?? []).filter(
      (c) => c.postedAt > now - SLOW_WINDOW_MS,
    );
    this.byBoard.set(workspaceId, list);
    return list;
  }

  private consider(workspaceId: string, now: number): void {
    const last = this.wokenAt.get(workspaceId);
    if (last !== undefined && now - last < SLOW_WAKE_REPEAT_MS) return;
    const finding = slowFinding(this.byBoard.get(workspaceId) ?? [], now);
    if (!finding) return;
    const lead = this.deps.leadOf(workspaceId);
    if (!lead || !this.deps.canReach(workspaceId, lead)) return;
    const frame: SlowCommentsFrame = {
      event: SLOW_COMMENTS_EVENT,
      workspaceId,
      rule: finding.rule,
      ...(finding.medianMs !== undefined ? { medianMs: finding.medianMs } : {}),
      measured: finding.measured,
      slowCount: finding.slow.length,
      threads: finding.slow.slice(0, FRAME_THREAD_CAP),
      thresholdMs: SLOW_COMMENT_MS,
      windowMs: SLOW_WINDOW_MS,
      ts: now,
    };
    let sent = 0;
    try {
      sent = this.deps.send(workspaceId, lead, frame);
    } catch (err) {
      this.deps.log?.(
        `[slow-comments] wake to ${lead} on ${workspaceId} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
    // Only a delivered wake starts the hour: a lead whose stream dropped is
    // tried again on the next event or tick.
    if (sent > 0) this.wokenAt.set(workspaceId, now);
  }
}
