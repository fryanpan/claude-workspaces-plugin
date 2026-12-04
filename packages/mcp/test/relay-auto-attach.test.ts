/**
 * The relay's startup attach (src/relay/auto-attach.ts) and the channel
 * delivery its answer's backlog takes (attach-backlog.ts). The end-to-end
 * halves, real relays against a real server, are
 * packages/server/test/relay-stdio.test.ts ("the startup attach") and
 * packages/server/test/board-socket-auto-attach.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { channelBacklogDelivery } from '../src/attach-backlog.ts';
import {
  MIN_GAP_MS,
  autoAttachOutcome,
  autoAttachPlan,
  autoAttachRequest,
  createAutoAttacher,
} from '../src/relay/auto-attach.ts';

const ENV = { CW_WORKSPACE_ID: 'w-1', CW_AGENT_NAME: 'Riverbend Lead' };
const answer = (body: unknown, isError = false) =>
  JSON.stringify({
    jsonrpc: '2.0',
    id: 'x',
    result: { content: [{ type: 'text', text: JSON.stringify(body) }], isError },
  });

describe('autoAttachPlan', () => {
  it('attaches only when the environment names both a board and an agent', () => {
    expect(autoAttachPlan(ENV)).toEqual({ workspaceId: 'w-1', lead: false });
    expect(autoAttachPlan({ CW_AGENT_NAME: 'Riverbend Lead' })).toBeNull();
    expect(autoAttachPlan({ CW_WORKSPACE_ID: 'w-1' })).toBeNull();
    expect(autoAttachPlan({ ...ENV, CW_WORKSPACE_ID: ' ' })).toBeNull();
  });

  it('claims the seat only for CW_LEAD=1, and always asks for the backlog on the channel', () => {
    const args = (env: Record<string, string>) =>
      autoAttachRequest(autoAttachPlan(env) ?? { workspaceId: '', lead: false }, 1).params as {
        name: string;
        arguments: Record<string, unknown>;
      };
    expect(args({ ...ENV, CW_LEAD: '1' })).toEqual({
      name: 'attach_agent',
      arguments: { workspaceId: 'w-1', claimSeat: true, backlog: 'channel' },
    });
    expect(args(ENV).arguments.claimSeat).toBe(false);
    expect(args({ ...ENV, CW_LEAD: 'yes' }).arguments.claimSeat).toBe(false);
  });
});

describe('autoAttachOutcome', () => {
  const lead = { workspaceId: 'w-1', lead: true };
  it('names the seat, and says when a lead did not get it', () => {
    expect(autoAttachOutcome(lead, answer({ lead: true }))).toBe(
      'auto-attach: attach_agent on w-1 done (lead: true)',
    );
    expect(autoAttachOutcome(lead, answer({ lead: false }))).toContain(
      'another live agent holds the seat',
    );
  });
  it('reads a refusal, garbage and silence as failures', () => {
    expect(autoAttachOutcome(lead, answer({ error: 'nope' }, true))).toContain('was refused');
    expect(autoAttachOutcome(lead, 'not json')).toContain('was refused');
    expect(autoAttachOutcome(lead, null)).toContain('got no answer');
  });
});

describe('createAutoAttacher', () => {
  it('attaches at most once per MIN_GAP_MS, however often the session reopens', async () => {
    let now = 0;
    const calls: string[] = [];
    const logs: string[] = [];
    const a = createAutoAttacher({
      plan: { workspaceId: 'w-1', lead: true },
      call: async (body) => {
        calls.push(body);
        return answer({ lead: true });
      },
      log: (l) => logs.push(l),
      now: () => now,
    });
    await a.run();
    now = MIN_GAP_MS - 1;
    await a.run();
    await a.run();
    expect(calls).toHaveLength(1);
    expect(logs.filter((l) => l.includes('skipped'))).toHaveLength(2);
    now = MIN_GAP_MS;
    await a.run();
    expect(calls).toHaveLength(2);
  });

  it('never throws when the call does', async () => {
    const logs: string[] = [];
    const a = createAutoAttacher({
      plan: { workspaceId: 'w-1', lead: false },
      call: async () => {
        throw new Error('socket gone');
      },
      log: (l) => logs.push(l),
      now: () => 0,
    });
    await expect(a.run()).resolves.toBeUndefined();
    expect(logs).toEqual(['auto-attach: attach_agent on w-1 got no answer']);
  });
});

describe('channelBacklogDelivery', () => {
  const row = { id: 'q-1', docId: 'task:t-1', event: 'thread.created', text: 'Alice asks.' };

  function deliver(emit: () => Promise<void>) {
    const acks: string[] = [];
    const queued: (() => Promise<unknown>)[] = [];
    const send = channelBacklogDelivery({
      http: async (method, path) => {
        acks.push(`${method} ${path}`);
        return {};
      },
      emitChannelMessage: emit,
      shouldForward: () => true,
      deferredEmits: { emitOutsideToolCall: (fn) => queued.push(fn) },
    });
    send('w-1', { queuedComments: [row] });
    return { acks, flush: () => Promise.all(queued.map((fn) => fn())) };
  }

  it('acks a row only after its frame went out', async () => {
    const order: string[] = [];
    const d = deliver(async () => {
      order.push('emit');
    });
    expect(d.acks).toEqual([]); // deferred: nothing happens inside the tool call
    await d.flush();
    expect(order).toEqual(['emit']);
    expect(d.acks).toHaveLength(1);
    expect(d.acks[0]).toContain('/comment-queue/q-1/ack');
  });

  it('leaves the row queued when the frame could not be sent', async () => {
    const d = deliver(async () => {
      throw new Error('stream closed');
    });
    await d.flush();
    expect(d.acks).toEqual([]);
  });
});
