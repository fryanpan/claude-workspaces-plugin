import { afterEach, describe, expect, it } from 'bun:test';
import type { WebhookPayload } from '@claude-workspaces/core';
import { AgentWatches } from '../src/agent-watches.ts';
import { createCommentQueueBridge } from '../src/comment-queue-bridge.ts';
import { taskBodyDocId } from '../src/task-projection.ts';
import { type WiringStores, wiringStores } from './wiring-stores.ts';

let s: WiringStores | null = null;
afterEach(() => {
  s?.close();
  s = null;
});

function commentOn(docId: string, author: { id: string; name: string }): WebhookPayload {
  return {
    event: 'thread.created',
    docId,
    threadId: 'th-1',
    comment: { id: 'c-1', author, text: 'Can the Saltmarsh stop move earlier?', ts: Date.now() },
  } as unknown as WebhookPayload;
}

describe('createCommentQueueBridge', () => {
  it("queues a person's comment on a task for the board's lead, and none for the lead's own", () => {
    s = wiringStores('comment-queue-bridge');
    const docEvents: string[] = [];
    const onLiveDocEvent = createCommentQueueBridge({
      ...s,
      agentWatches: new AgentWatches({ dataDir: s.dataDir }),
      boardsForDoc: () => new Set(),
      feedbackOwnerBoard: () => null,
      slowComments: { onDocEvent: (docId) => docEvents.push(docId) },
    });
    const board = s.taskStore.createWorkspace('Harborlight', { leadAgentId: 'lead-1' });
    const created = s.taskStore.createTask(board.id, { title: 'Riverbend ferry timetable' });
    if (!created.ok) throw new Error('task not created');
    const docId = taskBodyDocId(created.task.id);

    onLiveDocEvent(docId, commentOn(docId, { id: 'alice', name: 'Alice' }));
    const rows = s.taskStore.listQueuedComments(board.id);
    expect(rows.map((r) => [r.agentId, r.docId, r.text])).toEqual([
      ['lead-1', docId, 'Can the Saltmarsh stop move earlier?'],
    ]);

    onLiveDocEvent(docId, commentOn(docId, { id: 'lead-1', name: 'lead-1' }));
    expect(s.taskStore.listQueuedComments(board.id)).toHaveLength(1);
    expect(docEvents).toEqual([docId, docId]);
  });
});
