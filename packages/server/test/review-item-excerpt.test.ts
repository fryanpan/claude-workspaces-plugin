/**
 * The part of a mock a UX ask is about (`review.excerpt`) on every door a
 * review item is written through: a task's review-items route, a review on
 * create_tasks, a review on a doc thread, and both revise routes. Each stores
 * a good excerpt where Home and the task read it, and refuses an oversize one
 * before anything is written. The rules are core's (`review-item-excerpt.ts`);
 * this file proves every door actually runs them.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EXCERPT_LIMITS } from '@claude-workspaces/core';
import { type ServerHandle, createServer } from '../src/server.ts';
import { seedBoard } from './workspace-seed.ts';

const AGENT = { id: 'agent-builder', name: 'Builder', kind: 'agent' };
const FORM = '<div style="padding:8px"><b>Create your account</b><button>Sign up</button></div>';
const REVISED = `${FORM}<p style="font-size:13px">Start a trial below the button.</p>`;
const TOO_BIG = 'x'.repeat(EXCERPT_LIMITS.htmlMaxChars + 1);

const ASK = {
  review_type: 'question',
  headline: 'Does the trial banner read right above sign-up?',
  detail: 'The banner moved above the fold. [Open the mock](https://example.com/mock)',
};

let handle: ServerHandle;
let dataDir: string;
let base: string;
let WS = '';
let seq = 0;

const post = (path: string, body: unknown): Promise<Response> =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

async function ok<T>(res: Response): Promise<T> {
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as T;
}

type StoredItem = { id: string; review: { excerpt?: { html: string; height?: number } } };
type TaskWire = { id: string; reviews?: StoredItem[] };

async function newTask(review?: unknown): Promise<Response> {
  return post(`/workspaces/${WS}/tasks`, {
    author: AGENT,
    title: `Alice can see the trial banner ${seq++} so that she starts a trial`,
    ...(review !== undefined ? { review } : {}),
  });
}

async function storedTask(taskId: string): Promise<TaskWire> {
  const res = await fetch(`${base}/workspaces/${WS}/tasks/${taskId}/detail`);
  const body = await ok<{ task: TaskWire }>(res);
  return body.task;
}

/** What Home reads: the board's review-items route. */
async function queueExcerpt(match: (row: Record<string, unknown>) => boolean) {
  const res = await fetch(`${base}/workspaces/${WS}/review-items`);
  const { items } = await ok<{ items: Array<Record<string, unknown>> }>(res);
  const row = items.find(match) as { review?: { excerpt?: { html: string } } } | undefined;
  return row?.review?.excerpt?.html;
}

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'review-excerpt-'));
  handle = createServer({ port: 0, dataDir });
  base = `http://127.0.0.1:${handle.port}`;
  WS = await seedBoard(base);
});
afterAll(async () => {
  await handle.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('a review item on a task (add_review_item)', () => {
  it('stores the excerpt, and Home reads it', async () => {
    const { task } = await ok<{ task: TaskWire }>(await newTask());
    const added = await ok<{ item: { id: string } }>(
      await post(`/workspaces/${WS}/tasks/${task.id}/review-items`, {
        author: AGENT,
        review: { ...ASK, excerpt: { html: FORM, height: 180 } },
      }),
    );
    const stored = (await storedTask(task.id)).reviews?.find((r) => r.id === added.item.id);
    expect(stored?.review.excerpt).toEqual({ html: FORM, height: 180 });
    expect(await queueExcerpt((r) => r.reviewItemId === added.item.id)).toBe(FORM);
  });

  it('refuses an oversize excerpt and writes nothing', async () => {
    const { task } = await ok<{ task: TaskWire }>(await newTask());
    const res = await post(`/workspaces/${WS}/tasks/${task.id}/review-items`, {
      author: AGENT,
      review: { ...ASK, excerpt: { html: TOO_BIG } },
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('review.excerpt.html');
    expect((await storedTask(task.id)).reviews ?? []).toHaveLength(0);
  });
});

describe('a review on a new task (create_tasks)', () => {
  it('stores the excerpt', async () => {
    const { task } = await ok<{ task: TaskWire }>(
      await newTask({ ...ASK, excerpt: { html: FORM } }),
    );
    expect((await storedTask(task.id)).reviews?.[0]?.review.excerpt?.html).toBe(FORM);
  });

  it('refuses an oversize excerpt', async () => {
    const res = await newTask({ ...ASK, excerpt: { html: TOO_BIG } });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('review.excerpt.html');
  });
});

describe('revising a task item (revise_review_item)', () => {
  async function filed(): Promise<{ taskId: string; itemId: string }> {
    const { task } = await ok<{ task: TaskWire }>(await newTask());
    const added = await ok<{ item: { id: string } }>(
      await post(`/workspaces/${WS}/tasks/${task.id}/review-items`, {
        author: AGENT,
        review: { ...ASK, excerpt: { html: FORM } },
      }),
    );
    return { taskId: task.id, itemId: added.item.id };
  }

  it('replaces the excerpt, keeps the old one in history, and Home reads the new one', async () => {
    const { taskId, itemId } = await filed();
    await ok(
      await post(`/workspaces/${WS}/tasks/${taskId}/review-items/${itemId}/revise`, {
        author: AGENT,
        excerpt: { html: REVISED },
      }),
    );
    const stored = (await storedTask(taskId)).reviews?.find((r) => r.id === itemId) as
      | (StoredItem & { revisions?: Array<{ excerpt?: { html: string } }> })
      | undefined;
    expect(stored?.review.excerpt?.html).toBe(REVISED);
    expect(stored?.revisions?.[0]?.excerpt?.html).toBe(FORM);
    expect(await queueExcerpt((r) => r.reviewItemId === itemId)).toBe(REVISED);
  });

  it('refuses an oversize excerpt and leaves the item as it was', async () => {
    const { taskId, itemId } = await filed();
    const res = await post(`/workspaces/${WS}/tasks/${taskId}/review-items/${itemId}/revise`, {
      author: AGENT,
      excerpt: { html: TOO_BIG },
    });
    expect(res.status).toBe(400);
    const stored = (await storedTask(taskId)).reviews?.find((r) => r.id === itemId);
    expect(stored?.review.excerpt?.html).toBe(FORM);
  });

  it('clears the excerpt with null, filing it in history; a words-only revision copies nothing', async () => {
    const { taskId, itemId } = await filed();
    const revise = (body: Record<string, unknown>) =>
      post(`/workspaces/${WS}/tasks/${taskId}/review-items/${itemId}/revise`, {
        author: AGENT,
        ...body,
      });
    await ok(await revise({ headline: 'Does the Harborlight banner read right?' }));
    await ok(await revise({ excerpt: null }));
    const stored = (await storedTask(taskId)).reviews?.find((r) => r.id === itemId) as
      | (StoredItem & { revisions?: Array<{ excerpt?: { html: string } }> })
      | undefined;
    expect(stored?.review.excerpt).toBeUndefined();
    expect(stored?.revisions?.map((r) => r.excerpt?.html)).toEqual([undefined, FORM]);
    expect(await queueExcerpt((r) => r.reviewItemId === itemId)).toBeUndefined();
  });

  it("refuses an excerpt on a ticket's own decision, which has nowhere to keep it", async () => {
    const { task } = await ok<{ task: TaskWire }>(await newTask());
    const res = await post(`/workspaces/${WS}/tasks/${task.id}/review-items/r-legacy/revise`, {
      author: AGENT,
      excerpt: { html: FORM },
    });
    expect(res.status).toBe(400);
  });
});

describe('a review item on a doc thread (create_thread, revise on the thread)', () => {
  type ThreadOut = {
    thread: { id: string; comments: Array<{ id: string; review?: StoredItem['review'] }> };
  };
  let docId = '';

  beforeAll(async () => {
    const file = join(dataDir, 'mock-notes.md');
    writeFileSync(file, '# Mock notes\n\nThe sign-up form holds together.\n');
    const created = await ok<{ docId: string }>(
      await post(`/workspaces/${WS}/docs`, {
        docId: 'mock-notes',
        type: 'markdown',
        sourceUrl: file,
      }),
    );
    docId = created.docId;
    await ok(await post(`/workspaces/${WS}/docs:attach`, { docId }));
  });

  const raise = (excerpt: unknown) =>
    post(`/workspaces/${WS}/docs/${docId}/threads/by_find`, {
      author: AGENT,
      text: 'The banner placement needs a look.',
      find: 'The sign-up form holds together.',
      review: { ...ASK, excerpt },
    });

  it('stores the excerpt, revises it, and keeps the old one', async () => {
    const out = await ok<ThreadOut>(await raise({ html: FORM }));
    const comment = out.thread.comments[0];
    expect(comment?.review?.excerpt?.html).toBe(FORM);
    const revised = await ok<{
      review: StoredItem['review'] & { revisions?: Array<{ excerpt?: { html: string } }> };
    }>(
      await post(`/workspaces/${WS}/docs/${docId}/threads/${out.thread.id}/revise`, {
        author: AGENT,
        commentId: comment?.id,
        excerpt: { html: REVISED },
      }),
    );
    expect(revised.review.excerpt?.html).toBe(REVISED);
    expect(revised.review.revisions?.[0]?.excerpt?.html).toBe(FORM);
    expect(await queueExcerpt((r) => r.threadId === out.thread.id)).toBe(REVISED);
  });

  it('clears the excerpt on the thread with null', async () => {
    const out = await ok<ThreadOut>(await raise({ html: FORM }));
    const revised = await ok<{
      review: StoredItem['review'] & { revisions?: Array<{ excerpt?: { html: string } }> };
    }>(
      await post(`/workspaces/${WS}/docs/${docId}/threads/${out.thread.id}/revise`, {
        author: AGENT,
        commentId: out.thread.comments[0]?.id,
        excerpt: null,
      }),
    );
    expect(revised.review.excerpt).toBeUndefined();
    expect(revised.review.revisions?.[0]?.excerpt?.html).toBe(FORM);
  });

  it('refuses an oversize excerpt on the thread and on its revision', async () => {
    const refused = await raise({ html: TOO_BIG });
    expect(refused.status).toBe(400);
    const out = await ok<ThreadOut>(await raise({ html: FORM }));
    const res = await post(`/workspaces/${WS}/docs/${docId}/threads/${out.thread.id}/revise`, {
      author: AGENT,
      commentId: out.thread.comments[0]?.id,
      excerpt: { html: TOO_BIG },
    });
    expect(res.status).toBe(400);
  });
});
