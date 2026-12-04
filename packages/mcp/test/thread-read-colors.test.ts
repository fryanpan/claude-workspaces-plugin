/**
 * A thread read carries no person's avatar colour: the model reads every byte
 * of a result on its next step. Measured in server-edge.md, "What a tool call
 * costs"; that `ok()` is compact is pinned in http-client.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { ok } from '../src/http-client.ts';
import { handleDocsTool } from '../src/tools/docs.ts';

const ALICE = { id: 'known-alice', name: 'Alice', kind: 'known', color: '#2e7dd7' };
const BOB = { id: 'known-bob', name: 'Bob', kind: 'known', color: '#d7722e' };
const THREAD = {
  id: 'th-1',
  status: 'open',
  // Not a person: a colour on an object without both an id and a name stays.
  anchor: { kind: 'element', id: 'pin-1', color: '#ff0000' },
  label: { name: 'Ticket prices', color: '#00ff00' },
  createdBy: ALICE,
  comments: [
    { id: 'c1', author: ALICE, text: 'Is the Riverbend fare right?' },
    { id: 'c2', author: BOB, text: 'Twelve dollars.' },
  ],
};

function run(tool: string, answer: unknown) {
  const ctx = {
    http: async () => answer,
    ok,
    err: (message: string) => ({ isError: true, content: [{ type: 'text', text: message }] }),
    AUTHOR: { id: 'agent-harborlight', name: 'Harborlight', kind: 'agent' },
    CWD: '/tmp/harborlight',
  };
  return handleDocsTool(
    tool,
    { workspaceId: 'w-1', docId: 'ferry-plan', threadId: 'th-1' },
    ctx as never,
  ) as Promise<{ content: { text: string }[] }>;
}

describe('thread reads', () => {
  it('a thread read drops each person’s colour and keeps everything else', async () => {
    for (const [tool, answer] of [
      ['list_threads', { threads: [THREAD] }],
      ['get_thread', { thread: THREAD }],
    ] as const) {
      const text = (await run(tool, answer)).content[0]?.text ?? '';
      expect(text).not.toContain('#2e7dd7');
      expect(text).not.toContain('#d7722e');
      expect(text).toContain('#ff0000');
      expect(text).toContain('#00ff00');
      const read = JSON.parse(text) as Record<string, typeof THREAD | (typeof THREAD)[]>;
      const t = (
        tool === 'list_threads' ? (read.threads as (typeof THREAD)[])[0] : read.thread
      ) as typeof THREAD;
      expect(t.comments.map((c) => c.author)).toEqual([
        { id: 'known-alice', name: 'Alice', kind: 'known' },
        { id: 'known-bob', name: 'Bob', kind: 'known' },
      ]);
      expect(t.comments[1]?.text).toBe('Twelve dollars.');
    }
  });
});
