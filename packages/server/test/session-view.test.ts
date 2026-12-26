/** What a hosted session's event stream carries about a doc (`session-view.ts`). */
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

  it('gives a board token the REST view of a doc, and keeps who acted', () => {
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
