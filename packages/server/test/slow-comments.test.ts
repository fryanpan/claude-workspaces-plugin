/**
 * `slow-comments.ts` on an injected clock: which comments are measured, the
 * two rules that wake a lead, and the once-an-hour bound. No timers.
 *
 * All fixtures synthetic.
 */
import { describe, expect, it } from 'bun:test';
import type { WebhookPayload } from '@claude-workspaces/core';
import {
  SLOW_COMMENTS_EVENT,
  SLOW_COMMENT_MS,
  SLOW_WAKE_REPEAT_MS,
  SlowCommentWatch,
  type SlowCommentsFrame,
  slowFinding,
} from '../src/slow-comments.ts';

const BOARD = 'w-riverbend';
const LEAD = 'agent-harborlight';
const PERSON = { id: 'known-alice', name: 'Alice', kind: 'known' };
const AGENT = { id: 'agent-saltmarsh', name: 'Saltmarsh', kind: 'agent' };
const MIN = 60_000;

function rig(opts: { reachable?: boolean } = {}) {
  let t = 1_000_000_000;
  const sent: SlowCommentsFrame[] = [];
  const watch = new SlowCommentWatch({
    now: () => t,
    boardsForDoc: () => [BOARD],
    leadOf: () => LEAD,
    canReach: () => opts.reachable ?? true,
    send: (_ws, agentId, frame) => {
      expect(agentId).toBe(LEAD);
      sent.push(frame);
      return 1;
    },
  });
  let n = 0;
  const comment = (
    opts: { type?: string; author?: object; threadId?: string; event?: string } = {},
  ): string => {
    n += 1;
    const threadId = opts.threadId ?? `t${n}`;
    const c = { id: `c${n}`, author: opts.author ?? PERSON, text: 'Make this bold', ts: t };
    watch.onDocEvent('mock-tides', {
      event: opts.event ?? 'thread.created',
      docId: 'mock-tides',
      threadId,
      thread: { comments: [c] },
      doc: { docId: 'mock-tides', type: opts.type ?? 'mockup', title: 'Tide table' },
      ...(opts.event === 'thread.replied' ? { comment: c } : {}),
      seq: n,
    } as unknown as WebhookPayload);
    return threadId;
  };
  return {
    watch,
    sent,
    comment,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

describe('slow comments on mocks and apps', () => {
  it('three comments done after more than 2 minutes wake the lead once, naming each', () => {
    const r = rig();
    const ids = [r.comment(), r.comment(), r.comment()] as [string, string, string];
    r.advance(90_000);
    r.watch.onProgress(ids[0], 'working', AGENT);
    expect(r.sent).toHaveLength(0);
    r.advance(90_000);
    r.watch.onProgress(ids[0], 'done', AGENT);
    r.watch.onProgress(ids[1], 'done', AGENT);
    r.watch.onProgress(ids[2], 'done', AGENT);
    expect(r.sent).toHaveLength(1);
    const frame = r.sent[0] as SlowCommentsFrame;
    expect(frame.event).toBe(SLOW_COMMENTS_EVENT);
    expect(frame.workspaceId).toBe(BOARD);
    expect(frame.rule).toBe('count');
    expect(frame.threads.map((x) => x.threadId).sort()).toEqual([...ids].sort());
    expect(frame.threads.every((x) => x.ms === 3 * MIN)).toBe(true);
    expect(frame.threads[0]?.title).toBe('Tide table');
  });

  it('comments still waiting past 2 minutes count, so the tick wakes without a done mark', () => {
    const r = rig();
    r.comment();
    r.comment();
    r.comment();
    r.advance(SLOW_COMMENT_MS + 1);
    r.watch.tick();
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]?.threads.every((x) => x.waiting)).toBe(true);
  });

  it('comments handled within 2 minutes send nothing', () => {
    const r = rig();
    for (let i = 0; i < 6; i++) {
      const id = r.comment();
      r.advance(90_000);
      r.watch.onProgress(id, 'done', AGENT);
    }
    r.advance(30 * MIN);
    r.watch.tick();
    expect(r.sent).toHaveLength(0);
    // Positive control: the same rig does wake once comments go slow.
    for (let i = 0; i < 3; i++) r.comment();
    r.advance(SLOW_COMMENT_MS + 1);
    r.watch.tick();
    expect(r.sent).toHaveLength(1);
  });

  it("agents' comments and comments on markdown docs are not measured", () => {
    const r = rig();
    for (let i = 0; i < 4; i++) r.comment({ author: AGENT });
    for (let i = 0; i < 4; i++) r.comment({ type: 'markdown' });
    r.advance(10 * MIN);
    r.watch.tick();
    expect(r.sent).toHaveLength(0);
    expect(r.watch.measured(BOARD)).toHaveLength(0);
    // Positive control: an app doc's person comments are measured.
    for (let i = 0; i < 3; i++) r.comment({ type: 'app' });
    expect(r.watch.measured(BOARD)).toHaveLength(3);
  });

  it("a person's reply is measured from the reply, on the same thread", () => {
    const r = rig();
    const id = r.comment();
    r.advance(30_000);
    r.watch.onProgress(id, 'done', AGENT);
    r.advance(10 * MIN);
    r.comment({ event: 'thread.replied', threadId: id });
    r.comment({ event: 'thread.replied', threadId: id, author: AGENT });
    const measured = r.watch.measured(BOARD);
    expect(measured).toHaveLength(2);
    expect(measured[0]?.handledAt).toBeDefined();
    expect(measured[1]?.handledAt).toBeUndefined();
  });

  it("a person's own done mark does not end the wait; an agent's does", () => {
    const r = rig();
    const ids = [r.comment(), r.comment(), r.comment()];
    r.advance(30_000);
    for (const id of ids) r.watch.onProgress(id, 'done', PERSON);
    r.advance(SLOW_COMMENT_MS);
    r.watch.tick();
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]?.threads.every((x) => x.waiting)).toBe(true);
  });

  it('released held comments are measured from their release', () => {
    const r = rig();
    r.advance(30 * MIN);
    r.watch.onDocEvent('mock-tides', {
      event: 'comments.released',
      docId: 'mock-tides',
      doc: { docId: 'mock-tides', type: 'mockup' },
      actor: PERSON,
      threadIds: ['h1', 'h2', 'h3'],
      count: 4,
      seq: 9,
    } as unknown as WebhookPayload);
    expect(r.watch.measured(BOARD).map((c) => c.threadId)).toEqual(['h1', 'h2', 'h3']);
    r.advance(SLOW_COMMENT_MS + 1);
    r.watch.tick();
    expect(r.sent).toHaveLength(1);
  });

  it('wakes at most once an hour per board', () => {
    const r = rig();
    for (let i = 0; i < 3; i++) r.comment();
    r.advance(3 * MIN);
    r.watch.tick();
    expect(r.sent).toHaveLength(1);
    // More slow comments inside the hour: no second wake.
    for (let i = 0; i < 3; i++) r.comment();
    r.advance(3 * MIN);
    r.watch.tick();
    r.advance(SLOW_WAKE_REPEAT_MS - 7 * MIN);
    r.watch.tick();
    expect(r.sent).toHaveLength(1);
    // Past the hour, new slow comments wake again.
    r.advance(2 * MIN);
    for (let i = 0; i < 3; i++) r.comment();
    r.advance(3 * MIN);
    r.watch.tick();
    expect(r.sent).toHaveLength(2);
  });

  it('a past hour with no new slow comments sends no repeat', () => {
    const r = rig();
    for (let i = 0; i < 3; i++) r.comment();
    r.advance(3 * MIN);
    r.watch.tick();
    r.advance(SLOW_WAKE_REPEAT_MS);
    r.watch.tick();
    expect(r.sent).toHaveLength(1);
  });

  it('a resolve ends the wait like a done mark', () => {
    const r = rig();
    const ids = [r.comment(), r.comment(), r.comment()];
    r.advance(MIN);
    for (const id of ids) {
      r.watch.onDocEvent('mock-tides', {
        event: 'thread.resolved',
        docId: 'mock-tides',
        threadId: id,
      } as unknown as WebhookPayload);
    }
    r.advance(10 * MIN);
    r.watch.tick();
    expect(r.sent).toHaveLength(0);
  });

  it('a lead with no stream is not sent to, and is tried again once it has one', () => {
    let reachable = false;
    const sent: SlowCommentsFrame[] = [];
    let t = 0;
    const watch = new SlowCommentWatch({
      now: () => t,
      boardsForDoc: () => [BOARD],
      leadOf: () => LEAD,
      canReach: () => reachable,
      send: (_w, _a, f) => {
        sent.push(f);
        return 1;
      },
    });
    for (let i = 0; i < 3; i++) {
      watch.onDocEvent('m', {
        event: 'thread.created',
        docId: 'm',
        threadId: `t${i}`,
        doc: { docId: 'm', type: 'mockup' },
        thread: { comments: [{ id: `c${i}`, author: PERSON, text: 'x', ts: 0 }] },
      } as unknown as WebhookPayload);
    }
    t = 3 * MIN;
    watch.tick();
    expect(sent).toHaveLength(0);
    reachable = true;
    watch.tick();
    expect(sent).toHaveLength(1);
  });
});

describe('slowFinding', () => {
  const at = (postedAt: number, ms?: number) => ({
    docId: 'd',
    threadId: `t${postedAt}`,
    commentId: `c${postedAt}`,
    postedAt,
    ...(ms !== undefined ? { handledAt: postedAt + ms } : {}),
  });
  const now = 100 * MIN;

  it('reports the median of the latest five, and exactly 2 minutes is not over', () => {
    const slow = [1, 2, 3, 4, 5].map((i) => at(now - i * MIN, 3 * MIN));
    const f = slowFinding(slow, now);
    expect(f?.rule).toBe('count');
    expect(f?.medianMs).toBe(3 * MIN);
    expect(f?.measured).toBe(5);
    const onTheLine = [1, 2, 3, 4, 5].map((i) => at(now - i * MIN, 2 * MIN));
    expect(slowFinding(onTheLine, now)).toBeNull();
  });

  it('two slow comments among five with a fast median send nothing', () => {
    const comments = [
      at(now - 50 * MIN, 30_000),
      at(now - 40 * MIN, 30_000),
      at(now - 30 * MIN, 30_000),
      at(now - 20 * MIN, 5 * MIN),
      at(now - 10 * MIN, 5 * MIN),
    ];
    expect(slowFinding(comments, now)).toBeNull();
  });

  it('ignores comments posted more than an hour ago', () => {
    const comments = [1, 2, 3].map((i) => at(now - 61 * MIN - i, 10 * MIN));
    expect(slowFinding(comments, now)).toBeNull();
  });
});
