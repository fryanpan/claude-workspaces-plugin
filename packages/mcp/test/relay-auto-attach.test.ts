/**
 * The relay's startup attach (src/relay/auto-attach.ts): which environments
 * attach, and what reaches the session from the answer. The end-to-end half,
 * a real relay on a real board socket, is
 * packages/server/test/board-socket-auto-attach.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { autoAttachPlan, runAutoAttach } from '../src/relay/auto-attach.ts';

const answer = (body: unknown, isError = false) =>
  JSON.stringify({
    jsonrpc: '2.0',
    id: 'x',
    result: { content: [{ type: 'text', text: JSON.stringify(body) }], isError },
  });

function run(reply: string | null) {
  const calls: unknown[] = [];
  const written: Record<string, unknown>[] = [];
  const logs: string[] = [];
  const done = runAutoAttach(
    { workspaceId: 'w-1', lead: true },
    {
      call: async (body) => {
        calls.push(JSON.parse(body));
        return reply;
      },
      write: (line) => written.push(JSON.parse(line) as Record<string, unknown>),
      log: (l) => logs.push(l),
      now: () => new Date('2026-12-03T00:00:00Z'),
    },
  );
  return { done, calls, written, logs };
}

describe('autoAttachPlan', () => {
  it('attaches only when the environment names both a board and an agent', () => {
    expect(autoAttachPlan({ CW_WORKSPACE_ID: 'w-1', CW_AGENT_NAME: 'Riverbend Lead' })).toEqual({
      workspaceId: 'w-1',
      lead: false,
    });
    expect(autoAttachPlan({ CW_AGENT_NAME: 'Riverbend Lead' })).toBeNull();
    expect(autoAttachPlan({ CW_WORKSPACE_ID: 'w-1' })).toBeNull();
    expect(autoAttachPlan({ CW_WORKSPACE_ID: ' ', CW_AGENT_NAME: 'Riverbend Lead' })).toBeNull();
    expect(autoAttachPlan({})).toBeNull();
  });

  it('marks the session as the lead only for CW_LEAD=1', () => {
    const env = { CW_WORKSPACE_ID: 'w-1', CW_AGENT_NAME: 'Riverbend Lead' };
    expect(autoAttachPlan({ ...env, CW_LEAD: '1' })?.lead).toBe(true);
    expect(autoAttachPlan({ ...env, CW_LEAD: 'yes' })?.lead).toBe(false);
  });
});

describe('runAutoAttach', () => {
  it('calls attach_agent on the board and writes nothing when nothing was waiting', async () => {
    const r = run(answer({ lead: true, queuedComments: [], queuedVoice: [] }));
    await r.done;
    expect(r.calls).toEqual([
      expect.objectContaining({
        method: 'tools/call',
        params: { name: 'attach_agent', arguments: { workspaceId: 'w-1' } },
      }),
    ]);
    expect(r.written).toEqual([]);
    expect(r.logs.join('\n')).toContain('done (lead: true)');
  });

  it('delivers a drained backlog as one channel frame, because the answer is its only delivery', async () => {
    const r = run(
      answer({
        lead: true,
        queuedComments: [{ docId: 'task:t-1', text: 'Alice asks: is the survey filed?' }],
        queuedVoice: [],
      }),
    );
    await r.done;
    expect(r.written).toHaveLength(1);
    const frame = r.written[0] as { method: string; params: { content: string } };
    expect(frame.method).toBe('notifications/claude/channel');
    expect(frame.params.content).toContain('is the survey filed?');
    expect(frame.params.content).toContain('1 item(s)');
  });

  it('says so when a lead did not get the seat', async () => {
    const r = run(answer({ lead: false, queuedComments: [] }));
    await r.done;
    expect(r.logs.join('\n')).toContain('the seat was not taken');
  });

  it('logs a refusal or no answer, writes nothing, and never throws', async () => {
    for (const reply of [answer({ error: 'nope' }, true), null, 'not json']) {
      const r = run(reply);
      await expect(r.done).resolves.toBeUndefined();
      expect(r.written).toEqual([]);
      expect(r.logs.join('\n')).toMatch(/refused|no answer/);
    }
  });
});
