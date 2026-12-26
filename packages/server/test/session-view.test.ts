/** What a hosted session's event stream carries (`session-view.ts`). */
import { describe, expect, it } from 'bun:test';
import { sessionEventView } from '../src/connector/session-view.ts';

const AGENT = 'agent-riverbend';
const actor = { id: 'known-alice', name: 'Alice', kind: 'known' };
const comment = {
  event: 'thread.created',
  actor,
  doc: { docId: 'd-1', type: 'markdown', createdAt: 1, workspaceRoot: '/srv/harborlight' },
};
const fileNews = { event: 'doc.sync_error', docId: 'd-1' };

function viewOf(opts: { tokenId?: string; boardId?: string; lead?: () => string }) {
  return sessionEventView(
    { isConnectGrant: (id) => id === 'connect', leadOf: opts.lead ?? (() => 'agent-other') },
    { agentId: AGENT, boardId: opts.boardId, tokenId: opts.tokenId },
  );
}

describe('sessionEventView', () => {
  it('leaves a session on this machine, or on a board socket, its whole stream', () => {
    expect(viewOf({})).toBeUndefined();
    expect(viewOf({ boardId: 'w-1' })).toBeUndefined();
  });

  it('gives a board token the REST view of a doc', () => {
    const view = viewOf({ boardId: 'w-1', tokenId: 'plain' });
    expect(view?.(comment)).toEqual({
      event: 'thread.created',
      actor,
      doc: { docId: 'd-1', type: 'markdown', createdAt: 1 },
    });
    expect(view?.(fileNews)).toBeUndefined();
  });

  it('follows the lead seat while the stream is open', () => {
    let lead = AGENT;
    const view = viewOf({ boardId: 'w-1', tokenId: 'plain', lead: () => lead });
    expect(view?.(fileNews)).toBe(fileNews);
    lead = 'agent-other';
    expect(view?.(fileNews)).toBeUndefined();
  });

  it('never counts a member’s connected agent as the lead', () => {
    const view = viewOf({ boardId: 'w-1', tokenId: 'connect', lead: () => AGENT });
    expect(view?.(fileNews)).toBeUndefined();
  });
});

describe('a board event in a board token’s session', () => {
  const hear = (frame: { event: string } & Record<string, unknown>) =>
    viewOf({ boardId: 'w-1', tokenId: 'connect' })?.(frame);
  const spoken = {
    event: 'voice.request',
    workspaceId: 'w-1',
    transcript: 'Move the tide chart up',
    ack: 'On it.',
    context: { surface: 'board' },
    meeting: { heard: 'We should move it' },
    queueId: 'vq-1',
    actor,
  };

  it('hears a spoken request addressed to its agent whole, and no other voice event', () => {
    expect(hear({ ...spoken, to: AGENT })).toEqual({
      ...spoken,
      to: AGENT,
      actor: { name: 'Alice', kind: 'known' },
    });
    expect(hear(spoken)).toBeUndefined();
    expect(hear({ ...spoken, to: 'agent-other' })).toBeUndefined();
    expect(hear({ ...spoken, to: AGENT, leadChat: true })).toBeUndefined();
    expect(hear({ event: 'voice.meeting_heard', lines: [] })).toBeUndefined();
    expect(hear({ event: 'lead-chat.changed', message: { text: 'hi' } })).toBeUndefined();
  });

  it('leaves the lead’s voice events to the lead when its agent holds the seat', () => {
    const toLead = { ...spoken, to: AGENT };
    const seat = { boardId: 'w-1', lead: () => AGENT };
    expect(viewOf({ ...seat, tokenId: 'plain' })?.(toLead)).toBe(toLead);
    const connected = viewOf({ ...seat, tokenId: 'connect' });
    expect(connected?.(toLead)).toBeUndefined();
    expect(connected?.({ event: 'task.assigned', taskId: 't-1' })).toBeDefined();
  });

  it('knows its own acts and the items it filed, and names others by display name', () => {
    const mine = { id: AGENT, name: 'Riverbend', kind: 'agent' };
    const shown = { name: 'Alice', kind: 'known' };
    for (const event of ['task.transitioned', 'dispatch.reported', 'review_item.revised']) {
      expect(hear({ event, taskId: 't-1', actor: mine })?.actor).toEqual(mine);
      expect(hear({ event, taskId: 't-1', actor })?.actor).toEqual(shown);
    }
    const withdrawn = { event: 'review_item.withdrawn', reviewItemId: 'ri-1', actor };
    expect(hear({ ...withdrawn, filedById: AGENT })).toEqual({
      ...withdrawn,
      actor: shown,
      filedById: AGENT,
    });
    expect(hear({ ...withdrawn, filedById: 'agent-other' })).not.toHaveProperty('filedById');
  });

  it('keeps an answer and an assignment whole apart from the ids', () => {
    const answered = { event: 'decision.answered', taskId: 't-1', answer: 'Ship it', links: [] };
    expect(hear({ ...answered, actor })).toEqual({
      ...answered,
      actor: { name: 'Alice', kind: 'known' },
    });
    const assigned = { event: 'task.assigned', taskId: 't-1', from: 'Bob', to: 'Riverbend' };
    expect(hear(assigned)).toEqual(assigned);
  });

  it('reads the trust stamp for its own board', () => {
    const stamped = { ...comment, commentTrust: 'member', trustBoards: ['w-1', 'w-2'] };
    expect(hear(stamped)).toMatchObject({ commentTrust: 'member', trustBoards: ['w-1'] });
  });
});
