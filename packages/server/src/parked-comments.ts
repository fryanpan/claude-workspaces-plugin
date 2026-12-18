/**
 * Sends an agent the comments parked on its queue, as addressed frames on the
 * board channel.
 *
 * A comment addressed to an agent is written to the agent's comment queue
 * before any frame goes out (`comment-queue-bridge.ts`), and the row stays
 * until the agent's MCP process acks the frame. The live broadcast reaches the
 * agent only if its stream is on the board channel at that moment. When it is
 * not, the row waits, and two things send it again:
 *
 *  - a heartbeat (`routes/workspace-attachments.ts`). Heartbeats go with the
 *    agent's tool calls, so an idle agent sends none;
 *  - the agent's stream joining the board channel (`sse-mux.ts`,
 *    `onBoardJoined`). This is the path an idle agent depends on.
 *
 * The second path was missing. A project machine's lead was sent a relay
 * wake while its board server was restarting: the comment was saved and
 * queued, but no stream was on the channel. The lead's stream came back a
 * moment later, nothing sent the row, and the idle lead made no tool call
 * that would send a heartbeat. So the relay logged "delivered" and the lead
 * heard nothing.
 *
 * Both paths send the same frame: the original broadcast's payload, plus the
 * row's id, which the receiving process acks.
 */
import type { QueuedComment } from './agent-comment-queue.ts';
import { type ReceiptSink, commentIdOfReplay, recordDelivery } from './comment-receipt.ts';
import { BOARD_FEEDBACK_DOC_ID } from './doc-ids.ts';

export interface ParkedCommentsDeps {
  /** The rows to send this agent now, each marked as sent (not acked). A row
   *  sent less than the ack grace ago is left out. */
  takeQueuedComments: (workspaceId: string, agentId: string) => QueuedComment[];
  /** Undo the "sent" mark on a row that reached no stream. */
  clearCommentEmitted: (workspaceId: string, id: string) => void;
  /** Write one frame to this agent's streams on a channel; the count reached. */
  sendToAgent: (channel: string, agentId: string, frame: { event: string }) => number;
  /** Stamp the comment delivered (`comment-receipt.ts`). */
  markDelivered: ReceiptSink['markDelivered'];
  /** Tell pages on a channel that a comment was delivered. */
  announce: ReceiptSink['announce'];
  boardsForDoc: (docId: string) => Set<string>;
  now?: () => number;
}

export interface ParkedComments {
  /** Send these rows to the agent. Returns how many reached a stream. */
  send(workspaceId: string, agentId: string, rows: readonly QueuedComment[]): number;
  /** Take this agent's rows on the board, and send them. */
  offer(workspaceId: string, agentId: string): number;
}

export function createParkedComments(deps: ParkedCommentsDeps): ParkedComments {
  const now = deps.now ?? Date.now;

  function send(workspaceId: string, agentId: string, rows: readonly QueuedComment[]): number {
    let reached = 0;
    for (const q of rows) {
      let sent = 0;
      const original =
        q.payload && typeof q.payload === 'object'
          ? (q.payload as Record<string, unknown>)
          : undefined;
      if (original && typeof original.event === 'string') {
        const frame: Record<string, unknown> & { event: string } = {
          ...original,
          event: original.event,
          workspaceId,
          commentQueueId: q.id,
        };
        sent = deps.sendToAgent(`ws~${workspaceId}`, agentId, frame);
      }
      // 0 is a real answer: the agent holds no stream. A row left marked as
      // sent would wait out the whole grace window before anything sent it
      // again, so the mark is undone. A row with no payload to send gets the
      // same treatment, because nothing was sent.
      if (sent === 0) {
        deps.clearCommentEmitted(workspaceId, q.id);
        continue;
      }
      reached += 1;
      // The comment's author sees that it reached a session.
      const commentId = commentIdOfReplay(q.payload);
      if (commentId === undefined || q.threadId === undefined) continue;
      // The feedback doc reaches its owner board's lead without being on
      // that board (`feedback-owner.ts`), so that board's pages are not told.
      const quietBoard =
        q.docId === BOARD_FEEDBACK_DOC_ID && !deps.boardsForDoc(q.docId).has(workspaceId);
      recordDelivery(
        {
          docId: q.docId,
          threadId: q.threadId,
          commentId,
          channels: quietBoard ? [q.docId] : [q.docId, `ws~${workspaceId}`],
          at: now(),
        },
        { markDelivered: deps.markDelivered, announce: deps.announce },
      );
    }
    return reached;
  }

  return {
    send,
    offer: (workspaceId, agentId) =>
      send(workspaceId, agentId, deps.takeQueuedComments(workspaceId, agentId)),
  };
}
