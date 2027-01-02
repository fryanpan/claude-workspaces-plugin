/**
 * A comment or reply sent twice under one `requestId` is stored once, and the
 * repeat gets the first one's answer. New threads have
 * `double-comment-submit.test.ts` too; this file holds the reply route, the
 * concurrent case, who may be answered by a key, and the key's bound.
 *
 * All fixtures synthetic. The repo is public.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ServerHandle, createServer } from '../src/server.ts';
import { seedBoard } from './workspace-seed.ts';

const ALICE = { id: 'known-alice', name: 'Alice', kind: 'known', color: '#2e7dd7' };
const BOB = { id: 'known-bob', name: 'Bob', kind: 'known', color: '#c0392b' };
const WORDS = 'Saltmarsh ferry should be first';
const anchor = (text: string) => ({ kind: 'element', fingerprint: 'x', snippet: { text } });

interface Thread {
  id: string;
  comments: Array<{ id: string; text: string; author: { id: string } }>;
}

describe('a comment sent twice under one requestId', () => {
  let handle: ServerHandle;
  let dataDir: string;
  let docs: string;

  beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'repeated-send-'));
    handle = createServer({ port: 0, dataDir });
    const base = `http://127.0.0.1:${handle.port}`;
    docs = `${base}/workspaces/${await seedBoard(base)}/docs`;
    for (const docId of ['harborlight', 'riverbend']) {
      const file = join(dataDir, `${docId}.md`);
      writeFileSync(file, '# Ferries\n\nSaltmarsh ferry times.\n');
      const res = await send('', { docId, type: 'markdown', sourceUrl: file });
      expect(res.status, await res.clone().text()).toBe(200);
    }
  });

  afterEach(async () => {
    await handle.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const send = (path: string, body: unknown): Promise<Response> =>
    fetch(`${docs}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const thread = async (path: string, body: unknown): Promise<Thread> => {
    const res = await send(path, body);
    expect(res.status, await res.clone().text()).toBe(200);
    return ((await res.json()) as { thread: Thread }).thread;
  };
  const threads = async (docId: string): Promise<Thread[]> =>
    ((await (await fetch(`${docs}/${docId}/threads`)).json()) as { threads: Thread[] }).threads;
  const opened = (docId = 'harborlight', extra: object = {}) =>
    thread(`/${docId}/threads`, {
      author: BOB,
      text: 'Which ferry goes first?',
      anchor: anchor('Saltmarsh'),
      ...extra,
    });
  const words = async (docId: string, threadId: string) =>
    (await threads(docId)).find((t) => t.id === threadId)?.comments.map((c) => c.text);

  it('stores one thread when the repeats are concurrent', async () => {
    const body = { author: ALICE, text: WORDS, anchor: anchor('Saltmarsh'), requestId: 'r-1' };
    const got = await Promise.all([1, 2, 3].map(() => thread('/harborlight/threads', body)));
    expect(new Set(got.map((t) => t.id)).size).toBe(1);
    expect(await threads('harborlight')).toHaveLength(1);
  });

  it('stores one reply when the repeats are concurrent, and when one comes later', async () => {
    const t = await opened();
    const at = `/harborlight/threads/${t.id}/comments`;
    const body = { author: ALICE, text: WORDS, requestId: 'r-1' };
    await Promise.all([1, 2, 3].map(() => thread(at, body)));
    const late = await thread(at, body);
    expect(await words('harborlight', t.id)).toEqual(['Which ferry goes first?', WORDS]);
    expect(late.comments.map((c) => c.text)).toEqual(['Which ferry goes first?', WORDS]);
  });

  it('stores one reply when it answers the ask it lands on', async () => {
    const t = await opened('harborlight', {
      review: { shape: 'review', headline: 'Ferry order', detail: 'Which ferry is listed first.' },
    });
    const at = `/harborlight/threads/${t.id}/comments`;
    const body = { author: ALICE, text: WORDS, requestId: 'r-1' };
    await thread(at, body);
    await thread(at, body);
    expect((await words('harborlight', t.id))?.filter((w) => w === WORDS)).toHaveLength(1);
  });

  it('posts every time with no requestId, as an older page sends it', async () => {
    const t = await opened();
    const at = `/harborlight/threads/${t.id}/comments`;
    await thread(at, { author: ALICE, text: WORDS });
    await thread(at, { author: ALICE, text: WORDS });
    expect(await words('harborlight', t.id)).toEqual(['Which ferry goes first?', WORDS, WORDS]);
  });

  it('gives another author, thread or doc using the same id its own reply', async () => {
    const here = await opened();
    const beside = await opened();
    const elsewhere = await opened('riverbend');
    const body = { author: ALICE, text: WORDS, requestId: 'r-1' };
    await thread(`/harborlight/threads/${here.id}/comments`, body);

    const bobs = await thread(`/harborlight/threads/${here.id}/comments`, { ...body, author: BOB });
    expect(bobs.comments.at(-1)?.author.id).toBe(BOB.id);
    expect(bobs.comments).toHaveLength(3);
    expect((await thread(`/harborlight/threads/${beside.id}/comments`, body)).id).toBe(beside.id);
    expect((await thread(`/riverbend/threads/${elsewhere.id}/comments`, body)).id).toBe(
      elsewhere.id,
    );
    expect(await words('harborlight', beside.id)).toHaveLength(2);
    expect(await words('riverbend', elsewhere.id)).toHaveLength(2);
  });

  it('gives another author or doc using the same id its own thread', async () => {
    const body = { author: ALICE, text: WORDS, anchor: anchor('Saltmarsh'), requestId: 'r-1' };
    const first = await thread('/harborlight/threads', body);
    const bobs = await thread('/harborlight/threads', { ...body, author: BOB });
    const other = await thread('/riverbend/threads', body);
    expect(new Set([first.id, bobs.id, other.id]).size).toBe(3);
    expect(bobs.comments[0]?.author.id).toBe(BOB.id);
  });

  it('a reply to a thread that is not there is refused each time, not remembered', async () => {
    const body = { author: ALICE, text: WORDS, requestId: 'r-1' };
    expect((await send('/harborlight/threads/t-none/comments', body)).status).toBe(404);
    expect((await send('/harborlight/threads/t-none/comments', body)).status).toBe(404);
  });

  it('refuses an id too long to keep, on both routes', async () => {
    const t = await opened();
    const body = { author: ALICE, text: WORDS, requestId: 'r'.repeat(201) };
    expect((await send(`/harborlight/threads/${t.id}/comments`, body)).status).toBe(400);
    expect(
      (await send('/harborlight/threads', { ...body, anchor: anchor('Saltmarsh') })).status,
    ).toBe(400);
    expect(await threads('harborlight')).toHaveLength(1);
    expect(await words('harborlight', t.id)).toHaveLength(1);
  });
});
