/**
 * A board whose agents keep taking longer than two minutes to handle a
 * person's request on a mock or an app, told to its lead.
 *
 * The goal is the owner's: most requests left on a mockup or an app take two
 * minutes or less. On 6 December a one-line title change took 29 minutes
 * because the board's staging app was pinned to merged main, so every tweak
 * waited on CI. Each thread was answered in the end; nothing on the board
 * noticed that every one of them was slow. The owner's words: "if workspace
 * sees that the 10 most recent requests are slow, then we have a process
 * problem that needs to be fixed."
 *
 * WHAT A REQUEST IS. A thread on a `mockup` or `app` doc, from the first
 * person's comment that finds nothing pending on it, to an AGENT's `done`
 * mark (`set_thread_progress`) or the thread being resolved. Later comments
 * on a pending thread join that request; a comment after it was handled
 * starts a new one. A request still pending is measured up to now, so one
 * waiting past its limit is already slow and the wake does not wait for it.
 *
 * WHAT IS NOT A REQUEST, because no agent will ever mark it done and a wake
 * about it would name nothing the lead can act on: an agent's comment; any
 * comment on another doc kind; a person answering an agent's ask (the
 * thread opens with an agent's review payload, or the comment links a
 * review item); a comment addressed only to people; and a short
 * acknowledgement ("thanks", "looks good") on a thread with nothing pending.
 *
 * THE LIMIT is two minutes, unless the agent working the thread said how
 * long it would take: `estimateMinutes` on a `working` mark sets that
 * request's limit, never below two minutes. So a simulation rerun the agent
 * announced up front is judged against its own estimate.
 *
 * WHEN THE LEAD IS WOKEN. When the median of the board's ten most recent
 * requests, each as a fraction of its own limit, is over one — for requests
 * with the default limit, the median time is over two minutes. One
 * `workspace.slow_comments` frame goes to the board's lead, naming the slow
 * threads and their times and asking it to find the cause and fix it. At
 * most one per board per hour, and never again about the same ten.
 *
 * THE CLOCK. Judged when a request opens, when one is handled, and on the
 * stall loop's tick (`stall-nudge.ts`, every ten minutes), which catches
 * requests nobody touches. No timer of its own.
 *
 * THE STATE is in memory, ten requests per board. A restart forgets them,
 * so a board needs ten fresh requests before it can be judged again.
 *
 * Every public method catches and logs: this feature must never break the
 * comment fan-out, the stall pass or the progress route that call it.
 *
 * It is a DELIVERY, like the stall wake: addressed with `sendToAgent`, never
 * a store event. It carries words and has no actor, so the MCP child renders
 * it (`slow-comments-line.ts`) and never drops it as self-authored.
 */
import type { Comment, Thread, WebhookPayload } from '@claude-workspaces/core';
import { classifyActor } from './actor-identity.ts';
import { tracked, trackedNested } from './held-sizes.ts';

/** The addressed frame's event name, on the board's `ws~` channel. */
export const SLOW_COMMENTS_EVENT = 'workspace.slow_comments';
/** A request's limit when its agent gave no estimate. */
export const SLOW_COMMENT_MS = 2 * 60_000;
/** The trigger reads this many of the board's most recent requests. */
export const RECENT_REQUESTS = 10;
/** At most one wake per board inside this window. */
export const SLOW_WAKE_REPEAT_MS = 60 * 60_000;
/** The longest estimate the progress route accepts, in minutes. */
export const MAX_ESTIMATE_MINUTES = 24 * 60;

/** Doc kinds whose comments are measured. */
const MEASURED_TYPES = new Set(['mockup', 'app']);

/** One request: a thread waiting on an agent. */
export interface Request {
  docId: string;
  threadId: string;
  title?: string;
  startedAt: number;
  /** Two minutes, or the agent's estimate. */
  limitMs: number;
  /** When an agent marked it done or the thread resolved. */
  handledAt?: number;
}

/** A slow request as the frame names it. */
export interface SlowThread {
  docId: string;
  threadId: string;
  title?: string;
  /** How long it took, or has waited so far when `waiting`. */
  ms: number;
  limitMs: number;
  waiting: boolean;
}

export interface SlowFinding {
  /** The median time of the ten, in ms. */
  medianMs: number;
  /** Every slow request of the ten, slowest against its limit first. */
  slow: SlowThread[];
  /** The ten, as `threadId@startedAt`, to tell a new set from the last. */
  keys: string[];
}

export interface SlowCommentsFrame {
  event: typeof SLOW_COMMENTS_EVENT;
  workspaceId: string;
  medianMs: number;
  measured: number;
  slowCount: number;
  threads: SlowThread[];
  thresholdMs: number;
  ts: number;
}

function elapsed(r: Request, now: number): number {
  return (r.handledAt ?? now) - r.startedAt;
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
}

/** The decision, pure. Null until the board has ten requests, and while
 *  their median is within limit. */
export function slowFinding(requests: readonly Request[], now: number): SlowFinding | null {
  const recent = [...requests].sort((a, b) => b.startedAt - a.startedAt).slice(0, RECENT_REQUESTS);
  if (recent.length < RECENT_REQUESTS) return null;
  if (median(recent.map((r) => elapsed(r, now) / r.limitMs)) <= 1) return null;
  const slow = recent
    .filter((r) => elapsed(r, now) > r.limitMs)
    .sort((a, b) => elapsed(b, now) / b.limitMs - elapsed(a, now) / a.limitMs)
    .map((r) => ({
      docId: r.docId,
      threadId: r.threadId,
      ...(r.title !== undefined ? { title: r.title } : {}),
      ms: elapsed(r, now),
      limitMs: r.limitMs,
      waiting: r.handledAt === undefined,
    }));
  return {
    medianMs: median(recent.map((r) => elapsed(r, now))),
    slow,
    keys: recent.map((r) => `${r.threadId}@${r.startedAt}`),
  };
}

const ACK =
  /^(thanks?( you)?|thx|ty|cheers|looks (good|great)|lgtm|great|perfect|nice|ok(ay)?|cool|awesome|got it|yes|yep|good|love it|all good|done|sounds good)\b/;

/** A short reply that thanks or approves rather than asks. Emoji-only
 *  counts. Read only on a thread with nothing pending. */
export function isAcknowledgement(text: string): boolean {
  const words = text
    .toLowerCase()
    .replace(/[^a-z\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (words === '') return true;
  return words.split(' ').length <= 5 && ACK.test(words);
}

/** Does this person's comment ask an agent for work? Everything but the
 *  acknowledgement test, which needs the request state. */
export function asksForWork(comment: Comment, thread: Thread | undefined): boolean {
  if (classifyActor(comment.author) !== 'person') return false;
  if (comment.linkedItem || comment.review) return false;
  const opener = thread?.comments?.[0];
  if (opener?.review && classifyActor(opener.author) === 'agent') return false;
  const to = comment.addressedTo ?? [];
  if (to.length > 0 && !to.some((a) => a.kind === 'agent')) return false;
  return true;
}

export interface SlowCommentDeps {
  now: () => number;
  /** Every board a doc hangs on (`board-membership.ts`). */
  boardsForDoc: (docId: string) => Iterable<string>;
  /** The board's lead agent id, or undefined when the seat is empty. */
  leadOf: (workspaceId: string) => string | undefined;
  /** Does that agent hold a stream on that board now? Asked before sending,
   *  because `sendToAgent` buffers a frame for replay even when nobody is
   *  listening. */
  canReach: (workspaceId: string, agentId: string) => boolean;
  /** Addressed delivery; returns how many streams took the frame. */
  send: (workspaceId: string, agentId: string, frame: SlowCommentsFrame) => number;
  log?: (line: string) => void;
}

export class SlowCommentWatch {
  private readonly byBoard = trackedNested('slow-comments.byBoard', new Map<string, Request[]>());
  private readonly woken = tracked(
    'slow-comments.woken',
    new Map<string, { at: number; keys: Set<string> }>(),
  );

  constructor(private readonly deps: SlowCommentDeps) {}

  /** Every live doc event. Opens a request on a person's comment, ends one
   *  on a resolve. */
  onDocEvent(docId: string, payload: WebhookPayload): void {
    this.guard('doc event', () => {
      if (payload.event === 'thread.resolved') return this.handled(payload.threadId);
      if (payload.event === 'comments.released') {
        if (!MEASURED_TYPES.has(payload.doc?.type)) return;
        // A commenter's held comments reach agents only now, when an editor
        // releases them, so a request starts here. Only a person's comment
        // is ever held.
        const title = payload.docTitle ?? payload.doc.title;
        for (const threadId of payload.threadIds) this.open(docId, threadId, title, null);
        return;
      }
      if (payload.event !== 'thread.created' && payload.event !== 'thread.replied') return;
      if (!MEASURED_TYPES.has(payload.doc?.type)) return;
      // A reply carries its comment; a new thread's first comment is on the
      // thread itself.
      const comment =
        payload.event === 'thread.replied' ? payload.comment : payload.thread?.comments?.[0];
      if (!comment || !asksForWork(comment, payload.thread)) return;
      this.open(docId, payload.threadId, payload.docTitle ?? payload.doc.title, comment.text);
    });
  }

  /** A mark on a thread. An AGENT's `done` ends its request; an agent's
   *  `working` with an estimate sets the request's limit. */
  onProgress(
    threadId: string,
    state: 'working' | 'done' | 'open',
    author: unknown,
    estimateMinutes?: number,
  ): void {
    this.guard('progress', () => {
      if (classifyActor(author) !== 'agent') return;
      if (state === 'done') return this.handled(threadId);
      if (state !== 'working' || estimateMinutes === undefined) return;
      const limitMs = Math.max(SLOW_COMMENT_MS, estimateMinutes * 60_000);
      for (const list of this.byBoard.values()) {
        for (const r of list) {
          if (r.threadId === threadId && r.handledAt === undefined) r.limitMs = limitMs;
        }
      }
    });
  }

  /** The stall loop's tick: judge every board. */
  tick(): void {
    this.guard('tick', () => {
      const now = this.deps.now();
      for (const workspaceId of this.byBoard.keys()) this.consider(workspaceId, now);
    });
  }

  /** What one board holds, for a test. */
  measured(workspaceId: string): readonly Request[] {
    return this.byBoard.get(workspaceId) ?? [];
  }

  private guard(what: string, fn: () => void): void {
    try {
      fn();
    } catch (err) {
      this.deps.log?.(
        `[slow-comments] ${what} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** Open a request on a thread, unless one is pending there. `text` null
   *  for a released comment, whose words the frame does not carry. */
  private open(docId: string, threadId: string, title: string | undefined, text: string | null) {
    const now = this.deps.now();
    const boards = [...this.deps.boardsForDoc(docId)];
    for (const workspaceId of boards) {
      const list = this.byBoard.get(workspaceId) ?? [];
      const onThread = list.filter((r) => r.threadId === threadId);
      if (onThread.some((r) => r.handledAt === undefined)) continue;
      if (text !== null && isAcknowledgement(text)) continue;
      list.push({
        docId,
        threadId,
        ...(title ? { title } : {}),
        startedAt: now,
        limitMs: SLOW_COMMENT_MS,
      });
      // Only the most recent ten are ever judged.
      list.sort((a, b) => a.startedAt - b.startedAt);
      if (list.length > RECENT_REQUESTS) list.splice(0, list.length - RECENT_REQUESTS);
      this.byBoard.set(workspaceId, list);
    }
    for (const workspaceId of boards) this.consider(workspaceId, now);
  }

  private handled(threadId: string): void {
    const now = this.deps.now();
    for (const [workspaceId, list] of this.byBoard) {
      const pending = list.filter((r) => r.threadId === threadId && r.handledAt === undefined);
      for (const r of pending) r.handledAt = now;
      if (pending.length > 0) this.consider(workspaceId, now);
    }
  }

  private consider(workspaceId: string, now: number): void {
    const last = this.woken.get(workspaceId);
    if (last !== undefined && now - last.at < SLOW_WAKE_REPEAT_MS) return;
    const finding = slowFinding(this.byBoard.get(workspaceId) ?? [], now);
    if (!finding) return;
    // Never twice about the same ten: a repeat needs a request the last
    // wake did not name.
    if (last !== undefined && finding.keys.every((k) => last.keys.has(k))) return;
    const lead = this.deps.leadOf(workspaceId);
    if (!lead || !this.deps.canReach(workspaceId, lead)) return;
    const frame: SlowCommentsFrame = {
      event: SLOW_COMMENTS_EVENT,
      workspaceId,
      medianMs: finding.medianMs,
      measured: RECENT_REQUESTS,
      slowCount: finding.slow.length,
      threads: finding.slow,
      thresholdMs: SLOW_COMMENT_MS,
      ts: now,
    };
    // Only a delivered wake starts the hour: a lead whose stream dropped is
    // tried again on the next event or tick.
    if (this.deps.send(workspaceId, lead, frame) > 0) {
      this.woken.set(workspaceId, { at: now, keys: new Set(finding.keys) });
    }
  }
}
