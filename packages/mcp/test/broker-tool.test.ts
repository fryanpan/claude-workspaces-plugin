/**
 * `broker_call` reaches one route, `POST /broker/call`, under this session's
 * own id. It is the only MCP verb that touches the broker, and it cannot
 * carry a policy anywhere the server would write one: whatever the caller
 * puts in its arguments goes in `args`, which the server parses as the
 * verb's arguments (`broker-routes.test.ts` shows those refused).
 */
import { describe, expect, it } from 'vitest';
import { TOOL_LIST } from '../src/tool-schemas.ts';
import { handleBrokerTool } from '../src/tools/broker.ts';

function recorder() {
  const calls: Array<[string, string, unknown]> = [];
  const ctx = {
    http: async (method: string, path: string, body?: unknown) => {
      calls.push([method, path, body]);
      return { ok: true };
    },
    ok: (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data) }] }),
    err: (message: string) => ({
      isError: true,
      content: [{ type: 'text' as const, text: message }],
    }),
    AUTHOR: { id: 'agent-harborlight', name: 'Harborlight', kind: 'agent' as const },
  };
  return { calls, ctx };
}

describe('broker_call', () => {
  it('posts the verb and its arguments to /broker/call under its own id, whatever else it is handed', async () => {
    const r = recorder();
    const args = { to: ['alice@harborlight.test'], subject: 'S', body: 'B' };
    await handleBrokerTool(
      'broker_call',
      {
        verb: 'gmail.send_message',
        args,
        agentId: 'agent-someone-else',
        policy: { enabled: true, perHour: 500 },
      },
      r.ctx as never,
    );
    expect(r.calls).toEqual([
      ['POST', '/broker/call', { agentId: 'agent-harborlight', verb: 'gmail.send_message', args }],
    ]);
  });

  it('declines every other tool name, and makes no call without a verb', async () => {
    const r = recorder();
    expect(await handleBrokerTool('post_status', {}, r.ctx as never)).toBeUndefined();
    const out = await handleBrokerTool('broker_call', { args: {} }, r.ctx as never);
    expect(out?.isError).toBe(true);
    expect(r.calls).toEqual([]);
  });

  it('is in the tool list, and takes only a verb and its arguments', () => {
    const tool = TOOL_LIST.tools.find((t) => t.name === 'broker_call');
    expect(Object.keys(tool?.inputSchema.properties ?? {})).toEqual(['verb', 'args']);
  });
});
