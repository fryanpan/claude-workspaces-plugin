/**
 * parked-comments.ts: an agent's queued comments, sent as addressed frames on
 * the board channel. Driven with fakes for the queue, the bus and the receipt.
 */
import { describe, expect, it } from 'bun:test';
import type { QueuedComment } from '../src/agent-comment-queue.ts';
import { BOARD_FEEDBACK_DOC_ID } from '../src/doc-ids.ts';
import { createParkedComments } from '../src/parked-comments.ts';
import { SseBus } from '../src/sse.ts';

const AGENT = 'agent-riverbend-lead';
const BOARD = 'w-riverbend';

function row(id: string, docId = 'task:t-inbox'): QueuedComment {
  return {
    id,
    agentId: AGENT,
    docId,
    threadId: `th-${id}`,
    event: 'thread.created',
    author: { id: 'agent-relay', name: 'Relay' },
    text: 'Relay wake from team-lead.',
    ts: 1,
    payload: {
      event: 'thread.created',
      docId,
      threadId: `th-${id}`,
      thread: { comments: [{ id: `c-${id}`, text: 'Relay wake from team-lead.' }] },
    },
  };
}

function harness(opts: { reach: number; rows?: QueuedComment[]; boards?: Set<string> }) {
  const sent: Array<{ channel: string; agentId: string; frame: Record<string, unknown> }> = [];
  const cleared: string[] = [];
  const stamped: string[] = [];
  const announced: string[] = [];
  const taken: string[] = [];
  const parked = createParkedComments({
    takeQueuedComments: (ws, agentId) => {
      taken.push(`${ws}/${agentId}`);
      return opts.rows ?? [];
    },
    clearCommentEmitted: (_ws, id) => {
      cleared.push(id);
    },
    sendToAgent: (channel, agentId, frame) => {
      sent.push({ channel, agentId, frame: frame as Record<string, unknown> });
      return opts.reach;
    },
    markDelivered: (_d, _t, commentId) => {
      stamped.push(commentId);
      return 'stamped';
    },
    announce: (channel) => {
      announced.push(channel);
    },
    boardsForDoc: () => opts.boards ?? new Set([BOARD]),
    now: () => 1_000,
  });
  return { parked, sent, cleared, stamped, announced, taken };
}

describe('parked comments', () => {
  it('offers the agent its rows as the original frame plus the row id, and stamps delivery', () => {
    const h = harness({ reach: 1, rows: [row('q1')] });
    expect(h.parked.offer(BOARD, AGENT)).toBe(1);
    expect(h.taken).toEqual([`${BOARD}/${AGENT}`]);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]?.channel).toBe(`ws~${BOARD}`);
    expect(h.sent[0]?.agentId).toBe(AGENT);
    expect(h.sent[0]?.frame).toMatchObject({
      event: 'thread.created',
      threadId: 'th-q1',
      workspaceId: BOARD,
      commentQueueId: 'q1',
    });
    expect(h.cleared).toEqual([]);
    expect(h.stamped).toEqual(['c-q1']);
    expect(h.announced).toEqual(['task:t-inbox', `ws~${BOARD}`]);
  });

  it('undoes the sent mark on a row that reached no stream, and stamps nothing', () => {
    const h = harness({ reach: 0 });
    expect(h.parked.send(BOARD, AGENT, [row('q1'), row('q2')])).toBe(0);
    expect(h.cleared).toEqual(['q1', 'q2']);
    expect(h.stamped).toEqual([]);
  });

  it('undoes the mark on a row with no payload to send', () => {
    const h = harness({ reach: 1 });
    const bare = { ...row('q1'), payload: undefined };
    expect(h.parked.send(BOARD, AGENT, [bare])).toBe(0);
    expect(h.sent).toEqual([]);
    expect(h.cleared).toEqual(['q1']);
  });

  it('counts a row that reached a stream but names no comment, and stamps nothing', () => {
    const h = harness({ reach: 1 });
    const noThread = { ...row('q1'), threadId: undefined };
    const noComment = { ...row('q2'), payload: { event: 'thread.created', docId: 'task:t-inbox' } };
    expect(h.parked.send(BOARD, AGENT, [noThread, noComment])).toBe(2);
    expect(h.cleared).toEqual([]);
    expect(h.stamped).toEqual([]);
  });

  it('resends under a frame id of its own, so a reconnect replays nothing twice', () => {
    const bus = new SseBus();
    const ids: string[] = [];
    bus.add(
      `ws~${BOARD}`,
      { write: (_event, _data, id) => ids.push(id ?? ''), close: () => {} },
      undefined,
      AGENT,
      undefined,
    );
    const original = { event: 'thread.created', eid: 'e-original', threadId: 'th-q1' };
    bus.broadcast(`ws~${BOARD}`, original);
    const later = { event: 'task.updated', eid: 'e-later' };
    bus.broadcast(`ws~${BOARD}`, later);
    const parked = createParkedComments({
      takeQueuedComments: () => [{ ...row('q1'), payload: original }],
      clearCommentEmitted: () => {},
      sendToAgent: (channel, agentId, frame) => bus.sendToAgent(channel, agentId, frame),
      markDelivered: () => 'stamped',
      announce: () => {},
      boardsForDoc: () => new Set([BOARD]),
    });
    expect(parked.offer(BOARD, AGENT)).toBe(1);
    const resendId = ids[2] ?? '';
    expect(ids.slice(0, 2)).toEqual(['e-original', 'e-later']);
    expect(resendId).not.toBe('e-original');
    // A reconnect from the resend: nothing after it, nothing twice.
    const fromResend = bus.replayAfter(`ws~${BOARD}`, resendId, AGENT);
    expect(fromResend.ok && fromResend.events.length).toBe(0);
    // From the original: the later frame and the resend, once each.
    const fromOriginal = bus.replayAfter(`ws~${BOARD}`, 'e-original', AGENT);
    expect(fromOriginal.ok && fromOriginal.events.map((e) => e.id)).toEqual(['e-later', resendId]);
  });

  it('tells only the doc, not the board, of a feedback-doc comment the board does not hold', () => {
    const h = harness({ reach: 1, boards: new Set(['w-elsewhere']) });
    h.parked.send(BOARD, AGENT, [row('q1', BOARD_FEEDBACK_DOC_ID)]);
    expect(h.announced).toEqual([BOARD_FEEDBACK_DOC_ID]);
  });
});
