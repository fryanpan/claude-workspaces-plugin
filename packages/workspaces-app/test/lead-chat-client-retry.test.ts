/**
 * A first read of the board's chat that fails is marked failed and read
 * again on a timer. The Messages tab is always shown, so without the retry a
 * server error with the board stream still open left the chat saying
 * "Loading" until the page was reloaded.
 */
import { describe, expect, it } from 'vitest';
import { createLeadChatClient } from '../src/lead-chat/lead-chat-client.ts';
import { FakeStream } from './lead-chat-fake-stream.ts';

function setup(answers: Array<number | 'offline'>) {
  let reads = 0;
  const fetchFake = (async () => {
    reads++;
    const a = answers.shift() ?? 200;
    if (a === 'offline') throw new TypeError('network');
    if (a !== 200) return new Response('{}', { status: a });
    return new Response(JSON.stringify({ lead: null, messages: [], canTalk: true }));
  }) as unknown as typeof fetch;
  const client = createLeadChatClient({
    workspaceId: 'w-harbor',
    fetch: fetchFake,
    openStream: (u) => new FakeStream(u) as unknown as EventSource,
    retryMs: 5,
  });
  return { client, reads: () => reads };
}

describe('the lead chat client, when its first read fails', () => {
  it('marks a server error failed, reads again, and clears it on success', async () => {
    const { client, reads } = setup([500, 200]);
    await expect.poll(() => client.state().failed).toBe(true);
    expect(client.state().loaded).toBe(false);
    await expect.poll(() => client.state().loaded).toBe(true);
    expect(client.state().failed).toBeUndefined();
    expect(reads()).toBe(2);
    client.close();
  });

  it('does the same when the network is down', async () => {
    const { client } = setup(['offline', 200]);
    await expect.poll(() => client.state().failed).toBe(true);
    await expect.poll(() => client.state().loaded).toBe(true);
    client.close();
  });

  it('stops retrying once closed', async () => {
    const { client, reads } = setup([500, 500, 500]);
    await expect.poll(() => client.state().failed).toBe(true);
    client.close();
    const after = reads();
    // CONTROL: retries were running before the close (at least the first read).
    expect(after).toBeGreaterThanOrEqual(1);
    await new Promise((r) => setTimeout(r, 30)); // timed: five retry windows
    expect(reads()).toBe(after);
  });
});
