/**
 * Home does not decode its docs again because something else read other docs.
 *
 * The cold-threads cache is bounded, and it used to drop whatever was read
 * least recently. The stall pass reads every board every ten minutes, retired
 * ones included, so once all of that was more than the cap it pushed out docs
 * Home reads, and the next Home, reading its docs in the same order each
 * time, pushed out each one just before it needed it. Every case counts
 * `.ydoc` decodes or state reads, never time.
 *
 * The cache is swapped for a small one, so four short docs fill it.
 *
 * Fixtures are invented; the repo is public.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { User } from '@claude-workspaces/core';
import { ColdThreadsCache } from '../src/cold-threads-cache.ts';
import type { CrossReviewQueue } from '../src/cross-review-queue.ts';
import { MemoryDocStateStore } from '../src/doc-state/memory.ts';
import { DocStore } from '../src/doc-store.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { SseBus } from '../src/sse.ts';
import { taskBodyDocId } from '../src/task-projection.ts';
import { createWebhookDispatcher } from '../src/webhooks.ts';

const AGENT: User = {
  id: 'agent-harborlight',
  name: 'Harborlight Agent',
  kind: 'agent' as unknown as User['kind'],
  color: '#000',
};
const PERSON = { id: 'known-riverbend', name: 'Riverbend', kind: 'known', color: '#000' } as const;

/** About 2,000 estimated characters a doc: a 1,500-character comment and a
 *  short ask, with what the cache adds for each. */
const NOTE = 'The tide turns at noon. '.repeat(63);
const DOCS_PER_BOARD = 4;

let dataDir: string;
let h: ServerHandle;
/** Task bodies with a thread, on the live board and on the retired one. */
let live: string[];
let retired: string[];

const decodes = () => h.docStore.stats().coldThreads.decodes;
const home = async () => {
  const res = await fetch(`http://127.0.0.1:${h.port}/`);
  expect(res.status).toBe(200);
  await res.text();
};
const queuedDocs = async (): Promise<string[]> => {
  const res = await fetch(`http://127.0.0.1:${h.port}/api/review-queue`);
  const { items } = (await res.json()) as CrossReviewQueue;
  return items.flatMap((i) => (i.kind === 'task-thread' ? [i.docId] : [])).sort();
};
const smallCache = (maxChars: number) =>
  Reflect.set(h.docStore, 'coldThreads', new ColdThreadsCache(1_000, maxChars));
/** What the stall pass does with a board Home does not show. */
const readRetired = () => {
  const before = decodes();
  for (const id of retired) expect(h.docStore.peekThreads(id)).toHaveLength(1);
  return decodes() - before;
};

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'home-cold-eviction-'));
  h = createServer({ port: 0, dataDir, spawnerAgentId: null, homeWarmMs: null });
  const board = async (name: string): Promise<[string, string[]]> => {
    const ws = h.tasks.createWorkspace(name).id;
    const ids: string[] = [];
    for (let i = 0; i < DOCS_PER_BOARD; i++) {
      const title = `chart tide ${i}`;
      const made = h.tasks.createTask(ws, { title, body: `Agent can ${title} so boats plan.` });
      if (!made.ok) throw new Error('task not created');
      const docId = taskBodyDocId(made.task.id);
      const t = await h.docStore.createThreadByFind(docId, { find: title }, PERSON, NOTE);
      if (!t.ok) throw new Error(`thread on ${docId}`);
      await h.docStore.postComment(docId, t.thread.id, AGENT, 'Riverbend, which tide table?');
      h.docStore.evictDoc(docId);
      ids.push(docId);
    }
    return [ws, ids];
  };
  live = (await board('Harborlight board'))[1];
  const [old, ids] = await board('Saltmarsh board');
  retired = ids;
  expect(h.tasks.setWorkspaceRetired(old, true, { actor: AGENT }).ok).toBe(true);
});
afterEach(async () => {
  await h.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

describe("Home's cold threads when other docs fill the cache", () => {
  it('Home decodes nothing after other docs were read past the cap', async () => {
    smallCache(11_000); // Home's four docs and one more.
    await home();
    await home();
    // Control: the other board's docs are decoded, and do not all fit.
    expect(readRetired()).toBe(DOCS_PER_BOARD);
    expect(h.docStore.stats().coldThreads.docs).toBeLessThan(live.length + retired.length);
    const before = decodes();
    await home();
    expect(decodes() - before).toBe(0);
  });

  it('a queue slightly over the cap decodes only what does not fit', async () => {
    smallCache(7_000); // Three of Home's four docs.
    await home();
    await home();
    const before = decodes();
    await home();
    expect(decodes() - before).toBe(1);
  });

  it('a doc Home keeps is still read again once it changed', async () => {
    smallCache(11_000);
    await home();
    await home();
    readRetired();
    expect(await queuedDocs()).toEqual([...live].sort());

    const answered = live[1] as string;
    const threadId = h.docStore.peekThreads(answered)[0]?.id as string;
    expect(h.docStore.docThreads.resolve(answered, threadId, PERSON)).not.toBeNull();
    expect(h.docStore.evictDoc(answered)).toBe(true);
    expect(await queuedDocs()).toEqual(live.filter((id) => id !== answered).sort());

    // And the other way: a doc that was off the queue comes back onto it.
    h.docStore.docThreads.reopen(answered, threadId, AGENT);
    expect(h.docStore.evictDoc(answered)).toBe(true);
    expect(await queuedDocs()).toEqual([...live].sort());
  });
});

describe('a cold doc whose state could not be read', () => {
  it('has its threads again on the next read, not when it is next written', async () => {
    const state = new MemoryDocStateStore();
    const docStore = new DocStore({
      dataDir,
      docState: state,
      sse: new SseBus(),
      webhooks: createWebhookDispatcher({ onLog: () => {} }),
    });
    try {
      docStore.getOrCreate('riverbend-plan', { type: 'markdown', title: 'Riverbend plan' });
      expect(docStore.docEdits.setDocContent('riverbend-plan', 'Ten boats\n').ok).toBe(true);
      const find = { find: 'Ten boats' };
      const made = await docStore.createThreadByFind('riverbend-plan', find, AGENT, 'Which ten?');
      expect(made.ok).toBe(true);
      expect(docStore.evictDoc('riverbend-plan')).toBe(true);

      const read = state.read.bind(state);
      state.read = () => {
        throw new Error('the disk did not answer');
      };
      expect(docStore.peekThreads('riverbend-plan')).toEqual([]);
      state.read = read;
      expect(docStore.peekThreads('riverbend-plan')).toHaveLength(1);
    } finally {
      docStore.stop();
    }
  });
});

describe('the length of a cold doc', () => {
  const ID = 'saltmarsh-plan';
  let docStore: DocStore;
  let reads: number;

  beforeEach(() => {
    const state = new MemoryDocStateStore();
    const read = state.read.bind(state);
    state.read = (docId) => {
      reads++;
      return read(docId);
    };
    docStore = new DocStore({
      dataDir,
      docState: state,
      sse: new SseBus(),
      webhooks: createWebhookDispatcher({ onLog: () => {} }),
    });
  });
  afterEach(() => docStore.stop());

  const write = (text: string) => {
    docStore.getOrCreate(ID, { type: 'markdown', title: 'Saltmarsh plan' });
    expect(docStore.docEdits.setDocContent(ID, `${text}\n`).ok).toBe(true);
    expect(docStore.evictDoc(ID)).toBe(true);
    reads = 0;
  };

  it('is read off its state once while that is unchanged, and again after a write', () => {
    write('Ten boats');
    expect(docStore.peekTextLength(ID)).toBe('Ten boats'.length);
    expect(reads).toBe(1);
    expect(docStore.peekTextLength(ID)).toBe('Ten boats'.length);
    expect(reads).toBe(1);

    write('Ten boats and two ferries');
    expect(docStore.peekTextLength(ID)).toBe('Ten boats and two ferries'.length);
    expect(reads).toBe(1);
  });

  it('is the same one read through an alias, and follows a write there too', () => {
    write('Ten boats');
    docStore.catalog.claimAlias('tide-plan', ID);
    expect(docStore.peekTextLength(ID)).toBe('Ten boats'.length);
    expect(docStore.peekTextLength('tide-plan')).toBe('Ten boats'.length);
    expect(reads).toBe(1);
    write('Ten boats and two ferries');
    expect(docStore.peekTextLength('tide-plan')).toBe('Ten boats and two ferries'.length);
  });

  it('is gone while the doc is archived, and read again once it is back', () => {
    write('Ten boats');
    expect(docStore.peekTextLength(ID)).toBe('Ten boats'.length);
    const by = { archivedBy: 'Alice' };
    expect(docStore.workspaces.archiveDoc(ID, by).ok).toBe(true);
    expect(docStore.peekTextLength(ID)).toBeNull();
    expect(docStore.workspaces.unarchiveDoc(ID, by).ok).toBe(true);
    docStore.evictDoc(ID);
    reads = 0;
    expect(docStore.peekTextLength(ID)).toBe('Ten boats'.length);
    expect(reads).toBe(1);
  });
});
