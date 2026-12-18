/**
 * `post_inbox_rows` sends the reader's pass to the one route that stores
 * message rows, under this session's own id, and lets the server judge the
 * rows and the caller. `read_inbox_rows` reads that list back the same way.
 */
import { describe, expect, it } from 'vitest';
import { handleInboxTool } from '../src/tools/inbox.ts';

function recorder(answer: (path: string) => unknown) {
  const calls: Array<[string, string, unknown]> = [];
  const ctx = {
    http: async (method: string, path: string, body?: unknown) => {
      calls.push([method, path, body]);
      return answer(path);
    },
    ok: (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data) }] }),
    err: (message: string) => ({
      isError: true,
      content: [{ type: 'text' as const, text: message }],
    }),
    AUTHOR: { id: 'agent-reader', name: 'Reader', kind: 'agent' as const },
  };
  return { calls, ctx };
}

describe('post_inbox_rows', () => {
  it('posts the pass and rows to /inbox/rows under its own agent id', async () => {
    const r = recorder(() => ({ ok: true, accepted: 1, created: 1, updated: 0, rejected: [] }));
    const rows = [{ dedupeKey: 'gmail:abc', agentId: 'someone-else' }];
    const out = await handleInboxTool('post_inbox_rows', { pass: 'p1', rows }, r.ctx as never);
    expect(r.calls).toEqual([
      ['POST', '/inbox/rows', { agentId: 'agent-reader', pass: 'p1', rows }],
    ]);
    expect(JSON.stringify(out)).toContain('\\"created\\":1');
  });

  it('cannot be pointed at another agent id by an argument', async () => {
    const r = recorder(() => ({}));
    await handleInboxTool(
      'post_inbox_rows',
      { pass: 'p1', rows: [{}], agentId: 'agent-mira' },
      r.ctx as never,
    );
    expect((r.calls[0]?.[2] as { agentId: string }).agentId).toBe('agent-reader');
  });

  it('refuses an empty pass before anything leaves the process', async () => {
    const r = recorder(() => ({}));
    const noRows = await handleInboxTool(
      'post_inbox_rows',
      { pass: 'p1', rows: [] },
      r.ctx as never,
    );
    const noPass = await handleInboxTool('post_inbox_rows', { rows: [{}] }, r.ctx as never);
    expect(noRows?.isError).toBe(true);
    expect(noPass?.isError).toBe(true);
    expect(r.calls).toEqual([]);
  });

  it('forwards run, and with a run lets the pass carry no rows', async () => {
    const r = recorder(() => ({ ok: true, run: { closed: true } }));
    const run = { workspaceId: 'ws-harbor', taskId: 't-run1' };
    await handleInboxTool('post_inbox_rows', { pass: 'p2', rows: [], run }, r.ctx as never);
    expect(r.calls).toEqual([
      ['POST', '/inbox/rows', { agentId: 'agent-reader', pass: 'p2', rows: [], run }],
    ]);
  });

  it('forwards dismiss, and with dismiss alone sends an empty rows list', async () => {
    const r = recorder(() => ({ ok: true, dismissed: [{ index: 0, result: 'dismissed' }] }));
    const dismiss = [{ dedupeKey: 'gmail:abc', reason: 'handled-elsewhere' }];
    await handleInboxTool('post_inbox_rows', { pass: 'p3', dismiss }, r.ctx as never);
    expect(r.calls).toEqual([
      ['POST', '/inbox/rows', { agentId: 'agent-reader', pass: 'p3', rows: [], dismiss }],
    ]);
  });

  it('forwards order, and with order alone sends an empty rows list', async () => {
    const r = recorder(() => ({ ok: true, order: { placed: 2, ignored: 0 } }));
    const order = ['gmail:abc', 'slack:def'];
    await handleInboxTool('post_inbox_rows', { pass: 'p4', order }, r.ctx as never);
    expect(r.calls).toEqual([
      ['POST', '/inbox/rows', { agentId: 'agent-reader', pass: 'p4', rows: [], order }],
    ]);
  });

  it("surfaces the server's refusal of a caller that is not the reader", async () => {
    const r = recorder(() => {
      throw new Error('POST /inbox/rows → 403: not-the-inbox-reader');
    });
    await expect(
      handleInboxTool('post_inbox_rows', { pass: 'p1', rows: [{}] }, r.ctx as never),
    ).rejects.toThrow('not-the-inbox-reader');
  });

  it('answers undefined for a name that is not its own', async () => {
    const r = recorder(() => ({}));
    expect(await handleInboxTool('post_status', {}, r.ctx as never)).toBeUndefined();
  });
});

describe('read_inbox_rows', () => {
  it('asks for this session’s own list, whatever the arguments say, and returns it whole', async () => {
    const answer = { open: [{ dedupeKey: 'gmail:abc', place: 'top' }], recent: [], boards: [] };
    const r = recorder(() => answer);
    const out = await handleInboxTool(
      'read_inbox_rows',
      { agentId: 'agent-riverbend' },
      r.ctx as never,
    );
    expect(r.calls.map(([method, path]) => [method, path])).toEqual([
      ['GET', '/inbox/rows?agentId=agent-reader'],
    ]);
    const first = out?.content[0];
    expect(first?.type === 'text' ? JSON.parse(first.text) : null).toEqual(answer);
  });

  it('asks for the page the offset names', async () => {
    const r = recorder(() => ({ open: [] }));
    await handleInboxTool('read_inbox_rows', { offset: 20 }, r.ctx as never);
    expect(r.calls.map(([method, path]) => [method, path])).toEqual([
      ['GET', '/inbox/rows?agentId=agent-reader&offset=20'],
    ]);
  });

  it("surfaces the server's refusal", async () => {
    const r = recorder(() => {
      throw new Error('GET /inbox/rows → 403: not-the-inbox-reader');
    });
    await expect(handleInboxTool('read_inbox_rows', {}, r.ctx as never)).rejects.toThrow(
      'not-the-inbox-reader',
    );
  });
});
