/**
 * A tool that changes one thread answers with ids and state, so replying on a
 * long thread does not put another copy of it in the agent's context.
 */
import { describe, expect, it } from 'vitest';
import { handleDocsTool } from '../src/tools/docs.ts';
import { threadChange } from '../src/tools/thread-change.ts';

const ALICE = { id: 'known-alice', name: 'Alice', kind: 'known', color: '#2e7dd7' };
const LONG = 'The Harborlight berth plan needs one more tide table. '.repeat(16);
const REPLY = 'Moved the table to Riverbend.';

/** About 34,000 characters, the size measured on a real review thread. */
const thread = {
  id: 't-1',
  status: 'open',
  progress: { state: 'working', by: ALICE, at: 1 },
  comments: [
    ...Array.from({ length: 36 }, (_, i) => ({ id: `c-${i}`, author: ALICE, text: LONG, ts: i })),
    { id: 'c-early', author: ALICE, text: REPLY, ts: 40 },
    { id: 'c-mine', author: ALICE, text: REPLY, ts: 41 },
    { id: 'c-after', author: ALICE, text: 'One more thing.', ts: 42 },
  ],
};

async function run(tool: string, args: Record<string, unknown>, extra: object = {}) {
  const out = await handleDocsTool(
    tool,
    { workspaceId: 'w-1', docId: 'berths', threadId: 't-1', ...args },
    {
      http: async () => ({ thread, ...extra }),
      ok: (data: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(data) }] }),
      err: (message: string) => ({ isError: true, content: [{ type: 'text', text: message }] }),
      AUTHOR: { id: 'agent-harborlight', name: 'Harborlight site', kind: 'agent' },
      CWD: '/tmp/harborlight-site',
    } as never,
  );
  return (out?.content?.[0] as { text: string }).text;
}

describe('a tool that changes one thread', () => {
  it.each([
    ['post_reply', { text: REPLY }],
    ['set_thread_progress', { state: 'working' }],
    ['resolve_thread', {}],
    ['reopen_thread', {}],
    ['edit_comment', { commentId: 'c-mine', text: REPLY }],
    ['link_review_item', { item: { workspaceId: 'w-1' } }],
    ['summarize_thread', {}],
  ])('%s answers in under 1,000 characters on a 34,000-character thread', async (tool, args) => {
    expect(JSON.stringify(thread).length).toBeGreaterThan(34_000);
    const text = await run(tool, args);
    expect(text.length).toBeLessThan(1_000);
    expect(JSON.parse(text)).toMatchObject({
      threadId: 't-1',
      status: 'open',
      progress: 'working',
      commentCount: 39,
    });
  });

  it('post_reply names the comment it wrote and keeps the link, the item and the hold', async () => {
    const extra = {
      url: 'https://board.example/workspaces/w-1/docs/berths?thread=t-1',
      reviewItemId: 'r-1',
      held: true,
      heldReason: 'Say what each choice costs.',
    };
    expect(JSON.parse(await run('post_reply', { text: REPLY }, extra))).toEqual({
      threadId: 't-1',
      status: 'open',
      progress: 'working',
      commentCount: 39,
      commentId: 'c-mine',
      ...extra,
    });
  });

  it('get_thread still answers with every comment', async () => {
    expect((await run('get_thread', {})).length).toBeGreaterThan(30_000);
  });

  it('passes an answer that carries no thread through unchanged', () => {
    expect(threadChange({ error: 'thread not found' })).toEqual({ error: 'thread not found' });
    expect(threadChange(null)).toBe(null);
  });
});
