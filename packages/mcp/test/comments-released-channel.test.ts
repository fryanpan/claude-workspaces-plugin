/**
 * The channel renderer turns a `comments.released` frame into one line that
 * names the doc and how many comments an editor released, so a watching
 * agent knows to read the doc's threads. The server half is
 * `packages/server/test/held-comments.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import { type ChannelNotification, createChannelMessages } from '../src/channel-messages.ts';

describe('comments.released renders as a sentence on the channel', () => {
  it('names the releaser, the count and the doc, and points at list_threads', async () => {
    const frames: ChannelNotification['params'][] = [];
    const messages = createChannelMessages({
      notify: async (n) => {
        frames.push(n.params);
      },
      http: async () => ({}),
      authorId: 'agent-workspaces',
      now: () => Date.UTC(2026, 11, 3, 12, 0, 0),
    });
    await messages.emitChannelMessage('comments.released', {
      docId: 'riverbend-notes',
      docTitle: 'Riverbend notes',
      actor: { id: 'user-riverbend', name: 'Riverbend' },
      threadIds: ['t-1', 't-2'],
      count: 2,
    });
    expect(frames).toHaveLength(1);
    expect(frames[0]?.content).toBe(
      '[comments released] Riverbend released 2 comments on Riverbend notes — read them with list_threads',
    );
    expect(frames[0]?.meta).toMatchObject({
      doc_id: 'riverbend-notes',
      event: 'comments.released',
    });
  });
});
