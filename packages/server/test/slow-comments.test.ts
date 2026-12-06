/**
 * `slow-comments.ts` on an injected clock: what opens a request, the
 * median-of-ten rule, estimates, and the once-an-hour bound. No timers.
 *
 * All fixtures synthetic.
 */
import { describe, expect, it } from 'bun:test';
import type { WebhookPayload } from '@claude-workspaces/core';
import {
  RECENT_REQUESTS,
  SLOW_COMMENTS_EVENT,
  SLOW_COMMENT_MS,
  SLOW_WAKE_REPEAT_MS,
  SlowCommentWatch,
  type SlowCommentsFrame,
  isAcknowledgement,
  slowFinding,
} from '../src/slow-comments.ts';

const BOARD = 'w-riverbend';
const LEAD = 'agent-harborlight';
const PERSON = { id: 'known-alice', name: 'Alice', kind: 'known' };
const BOB = { id: 'known-bob', name: 'Bob', kind: 'person' };
const AGENT = { id: 'agent-saltmarsh', name: 'Saltmarsh', kind: 'agent' };
const MIN = 60_000;

interface CommentOpts {
  type?: string;
  author?: object;
  threadId?: string;
  reply?: boolean;
  text?: string;
  extra?: object;
  opener?: object;
}

function rig() {
  let t = 1_000_000_000;
  const sent: SlowCommentsFrame[] = [];
  const logs: string[] = [];
  let boardsForDoc: (docId: string) => string[] = () => [BOARD];
  const watch = new SlowCommentWatch({
    now: () => t,
    boardsForDoc: (d) => boardsForDoc(d),
    leadOf: () => LEAD,
    canReach: () => true,
    send: (_ws, agentId, frame) => {
      expect(agentId).toBe(LEAD);
      sent.push(frame);
      return 1;
    },
    log: (line) => logs.push(line),
  });
  let n = 0;
  const comment = (o: CommentOpts = {}): string => {
    n += 1;
    const threadId = o.threadId ?? `t${n}`;
    const c = {
      id: `c${n}`,
      author: o.author ?? PERSON,
      text: o.text ?? 'Make the heading bold',
      ts: t,
      ...o.extra,
    };
    watch.onDocEvent('mock-tides', {
      event: o.reply ? 'thread.replied' : 'thread.created',
      docId: 'mock-tides',
      threadId,
      thread: { comments: [o.opener ?? c] },
      doc: { docId: 'mock-tides', type: o.type ?? 'mockup', title: 'Tide table' },
      ...(o.reply ? { comment: c } : {}),
    } as unknown as WebhookPayload);
    return threadId;
  };
  /** `count` requests, each handled after `ms`, one minute apart. */
  const handledAfter = (count: number, ms: number): string[] => {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const id = comment();
      ids.push(id);
      t += ms;
      watch.onProgress(id, 'done', AGENT);
      t += MIN;
    }
    return ids;
  };
  return {
    watch,
    sent,
    logs,
    comment,
    handledAfter,
    advance: (ms: number) => {
      t += ms;
    },
    setBoards: (f: (docId: string) => string[]) => {
      boardsForDoc = f;
    },
  };
}

describe('slow requests on mocks and apps', () => {
  it('ten recent requests with a slow median wake the lead once, naming the slow ones', () => {
    const r = rig();
    r.handledAfter(4, 30_000);
    const slowIds = r.handledAfter(5, 3 * MIN);
    expect(r.sent).toHaveLength(0);
    const last = r.comment();
    r.advance(3 * MIN);
    r.watch.onProgress(last, 'done', AGENT);
    expect(r.sent).toHaveLength(1);
    const frame = r.sent[0] as SlowCommentsFrame;
    expect(frame.event).toBe(SLOW_COMMENTS_EVENT);
    expect(frame.workspaceId).toBe(BOARD);
    expect(frame.slowCount).toBe(6);
    expect(frame.threads.map((x) => x.threadId).sort()).toEqual([...slowIds, last].sort());
    expect(frame.threads.every((x) => x.ms === 3 * MIN && !x.waiting)).toBe(true);
    expect(frame.threads[0]?.title).toBe('Tide table');
  });

  it('requests still waiting past 2 minutes count, so the tick wakes without a done mark', () => {
    const r = rig();
    for (let i = 0; i < RECENT_REQUESTS; i++) r.comment();
    r.advance(SLOW_COMMENT_MS + 1);
    expect(r.sent).toHaveLength(0);
    r.watch.tick();
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]?.threads.every((x) => x.waiting)).toBe(true);
  });

  it('requests handled within 2 minutes send nothing, nor do fewer than ten', () => {
    const r = rig();
    r.handledAfter(RECENT_REQUESTS, 90_000);
    r.watch.tick();
    expect(r.sent).toHaveLength(0);
    const q = rig();
    q.handledAfter(RECENT_REQUESTS - 1, 10 * MIN);
    q.watch.tick();
    expect(q.sent).toHaveLength(0);
    // Positive control: the tenth slow one wakes.
    q.handledAfter(1, 10 * MIN);
    expect(q.sent).toHaveLength(1);
  });

  it("agents' comments and comments on markdown docs are not requests", () => {
    const r = rig();
    for (let i = 0; i < 4; i++) r.comment({ author: AGENT });
    for (let i = 0; i < 4; i++) r.comment({ type: 'markdown' });
    expect(r.watch.measured(BOARD)).toHaveLength(0);
    // Positive control: an app doc's person comments are.
    for (let i = 0; i < 3; i++) r.comment({ type: 'app' });
    expect(r.watch.measured(BOARD)).toHaveLength(3);
  });

  it('answers to an agent, comments addressed only to people, and linked items are not requests', () => {
    const r = rig();
    const ask = { id: 'a1', author: AGENT, text: 'Which layout?', ts: 0, review: { shape: 'q' } };
    r.comment({ reply: true, threadId: 'ask', opener: ask });
    r.comment({ extra: { addressedTo: [{ id: BOB.id, kind: 'person', name: 'Bob' }] } });
    r.comment({ extra: { linkedItem: { id: 'ri' } } });
    expect(r.watch.measured(BOARD)).toHaveLength(0);
    // Positive control: addressed to an agent is a request.
    r.comment({ extra: { addressedTo: [{ id: AGENT.id, kind: 'agent', name: 'Saltmarsh' }] } });
    expect(r.watch.measured(BOARD)).toHaveLength(1);
  });

  it('a thread is one request until done; an acknowledgement after does not open another', () => {
    const r = rig();
    const id = r.comment();
    r.comment({ reply: true, threadId: id, text: 'Also the subtitle' });
    expect(r.watch.measured(BOARD)).toHaveLength(1);
    r.advance(30_000);
    r.watch.onProgress(id, 'done', AGENT);
    r.comment({ reply: true, threadId: id, text: 'Thanks, looks good!' });
    r.comment({ reply: true, threadId: id, text: '👍' });
    expect(r.watch.measured(BOARD)).toHaveLength(1);
    // A real follow-up after done is a new request.
    r.comment({ reply: true, threadId: id, text: 'Now make it blue' });
    expect(r.watch.measured(BOARD)).toHaveLength(2);
  });

  it("a person's own done mark does not end a request; an agent's does", () => {
    const r = rig();
    const id = r.comment();
    r.watch.onProgress(id, 'done', PERSON);
    expect(r.watch.measured(BOARD)[0]?.handledAt).toBeUndefined();
    r.watch.onProgress(id, 'done', AGENT);
    expect(r.watch.measured(BOARD)[0]?.handledAt).toBeDefined();
  });

  it('a thread whose agent gave an estimate is judged against the estimate', () => {
    const r = rig();
    // Ten requests of 10 minutes each, every one announced as a 15-minute rerun.
    for (let i = 0; i < RECENT_REQUESTS; i++) {
      const id = r.comment();
      r.watch.onProgress(id, 'working', AGENT, 15);
      r.advance(10 * MIN);
      r.watch.onProgress(id, 'done', AGENT);
    }
    expect(r.sent).toHaveLength(0);
    // Control: the same ten minutes with no estimate wakes the lead.
    const q = rig();
    q.handledAfter(RECENT_REQUESTS, 10 * MIN);
    expect(q.sent).toHaveLength(1);
    // And an estimate that is overrun counts as slow.
    const o = rig();
    for (let i = 0; i < RECENT_REQUESTS; i++) {
      const id = o.comment();
      o.watch.onProgress(id, 'working', AGENT, 5);
      o.advance(10 * MIN);
      o.watch.onProgress(id, 'done', AGENT);
    }
    expect(o.sent).toHaveLength(1);
    expect(o.sent[0]?.threads[0]?.limitMs).toBe(5 * MIN);
  });

  it('a second wake within the hour is not sent, nor one about the same ten', () => {
    const r = rig();
    r.handledAfter(RECENT_REQUESTS, 3 * MIN);
    expect(r.sent).toHaveLength(1);
    r.handledAfter(3, 3 * MIN);
    r.advance(10 * MIN);
    r.watch.tick();
    expect(r.sent).toHaveLength(1);
    // Past the hour with no new request: the ten are the last wake's set
    // plus the three above, so the new ones carry it.
    r.advance(SLOW_WAKE_REPEAT_MS);
    r.watch.tick();
    expect(r.sent).toHaveLength(2);
    r.advance(SLOW_WAKE_REPEAT_MS);
    r.watch.tick();
    expect(r.sent).toHaveLength(2);
  });

  it('released held comments open requests from their release', () => {
    const r = rig();
    r.watch.onDocEvent('mock-tides', {
      event: 'comments.released',
      docId: 'mock-tides',
      doc: { docId: 'mock-tides', type: 'mockup' },
      actor: PERSON,
      threadIds: ['h1', 'h2'],
      count: 3,
      seq: 9,
    } as unknown as WebhookPayload);
    expect(r.watch.measured(BOARD).map((c) => c.threadId)).toEqual(['h1', 'h2']);
  });

  it('a resolve ends a request like a done mark', () => {
    const r = rig();
    const id = r.comment();
    r.watch.onDocEvent('mock-tides', {
      event: 'thread.resolved',
      docId: 'mock-tides',
      threadId: id,
    } as unknown as WebhookPayload);
    expect(r.watch.measured(BOARD)[0]?.handledAt).toBeDefined();
  });

  it('a throwing dependency is logged, never thrown into the caller', () => {
    const r = rig();
    r.setBoards(() => {
      throw new Error('membership unreadable');
    });
    expect(() => r.comment()).not.toThrow();
    expect(r.logs.some((l) => l.includes('membership unreadable'))).toBe(true);
  });
});

describe('isAcknowledgement', () => {
  it('reads thanks and approvals as acknowledgements, and asks as not', () => {
    for (const t of ['Thanks!', 'thank you', 'LGTM', 'Looks good 👍', '👍', 'perfect, thx']) {
      expect(isAcknowledgement(t)).toBe(true);
    }
    for (const t of ['Make it blue', 'Thanks, but the heading is still wrong on mobile', 'why?']) {
      expect(isAcknowledgement(t)).toBe(false);
    }
  });
});

describe('slowFinding', () => {
  const now = 100 * MIN;
  const req = (i: number, ms: number, limitMs = SLOW_COMMENT_MS) => ({
    docId: 'd',
    threadId: `t${i}`,
    startedAt: now - 50 * MIN + i * MIN,
    limitMs,
    handledAt: now - 50 * MIN + i * MIN + ms,
  });

  it('a median of exactly the limit is not over', () => {
    const ten = Array.from({ length: 10 }, (_, i) => req(i, i < 5 ? MIN : 3 * MIN));
    // Sorted ratios: five at 0.5, five at 1.5, median 1.0.
    expect(slowFinding(ten, now)).toBeNull();
    const over = Array.from({ length: 10 }, (_, i) => req(i, i < 4 ? MIN : 3 * MIN));
    expect(slowFinding(over, now)?.slow).toHaveLength(6);
  });

  it('reads only the ten most recent', () => {
    const old = Array.from({ length: 10 }, (_, i) => req(i - 20, 30 * MIN));
    const recent = Array.from({ length: 10 }, (_, i) => req(i, 30_000));
    expect(slowFinding([...old, ...recent], now)).toBeNull();
  });
});
