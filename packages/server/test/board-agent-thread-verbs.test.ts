/**
 * An agent holding a board agent token (`at2`) can use the thread verbs only
 * an agent uses — `/progress`, `/withdraw`, `/withdraw/undo`, `/summary` — on
 * its own board. Its requests arrive as a `visitor` with `boardAgent` set, and
 * these routes used to refuse every visitor, so a project machine's lead could
 * not follow the skill that tells it to call `set_thread_progress`.
 *
 * A person on a share link is still refused all four, and a token for another
 * board is refused before the route runs. Each refusal sits beside the
 * matching success, so a gate that refused everything would fail here.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ServerHandle, createServer } from '../src/server.ts';
import {
  type AccessHarness,
  type MintedShare,
  accessHarness,
  mintAccessShare,
} from './access-share.ts';

setDefaultTimeout(30_000);

const AGENT = 'agent-riverbend';

let h: ServerHandle;
let access: AccessHarness;
let dataDir: string;
let base: string;
let ownBoard: string;
let otherBoard: string;
let docId: string;
let share: MintedShare;

const local = (path: string, init: RequestInit = {}) =>
  fetch(`${base}${path}`, {
    ...init,
    headers: {
      host: `localhost:${h.port}`,
      'content-type': 'application/json',
      ...((init.headers as Record<string, string>) ?? {}),
    },
  });

/** As the board agent, from this machine: the token alone says who. */
const asAgent = (token: string, path: string, body: unknown) =>
  local(path, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });

/** As a person on a share link to the same board. */
const asVisitor = (path: string, body: unknown) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: { ...share.headers, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

async function mint(boardId: string, agentId = AGENT): Promise<string> {
  const res = await local('/api/board-tokens', {
    method: 'POST',
    body: JSON.stringify({ agentId, boardId, label: 'test' }),
  });
  expect(res.status, await res.clone().text()).toBe(201);
  return ((await res.json()) as { token: string }).token;
}

async function board(name: string): Promise<string> {
  const res = await local('/workspaces', { method: 'POST', body: JSON.stringify({ name }) });
  expect(res.status, await res.clone().text()).toBe(200);
  return ((await res.json()) as { workspace: { id: string } }).workspace.id;
}

type ThreadOut = {
  id: string;
  progress?: { state: string; by: { id: string } };
  comments: Array<{ id: string; review?: { withdrawnAt?: number } }>;
};

/** A person's comment for the agent to work on. */
async function personThread(): Promise<string> {
  const res = await local(`/workspaces/${ownBoard}/docs/${docId}/threads/by_find`, {
    method: 'POST',
    body: JSON.stringify({
      author: { id: 'known-alice', name: 'Alice', kind: 'known', color: '#cb4d56' },
      text: 'Should say 9:00.',
      find: 'Riverbend opens at nine.',
    }),
  });
  expect(res.status, await res.clone().text()).toBe(200);
  return ((await res.json()) as { thread: { id: string } }).thread.id;
}

const threadPath = (id: string, verb: string) =>
  `/workspaces/${ownBoard}/docs/${docId}/threads/${id}/${verb}`;

const readThread = async (id: string): Promise<ThreadOut> => {
  const res = await local(`/workspaces/${ownBoard}/docs/${docId}/threads/${id}`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { thread: ThreadOut }).thread;
};

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'board-agent-thread-verbs-'));
  access = await accessHarness();
  h = createServer({ port: 0, dataDir, ...access.serverOptions });
  base = `http://127.0.0.1:${h.port}`;
  ownBoard = await board('Harborlight');
  otherBoard = await board('Saltmarsh');
  const path = join(dataDir, 'berths.md');
  writeFileSync(path, '# Harborlight berths\n\nRiverbend opens at nine.\n');
  const doc = await local(`/workspaces/${ownBoard}/docs`, {
    method: 'POST',
    body: JSON.stringify({ docId: 'berths', type: 'markdown', sourceUrl: path }),
  });
  expect(doc.status, await doc.clone().text()).toBe(200);
  docId = ((await doc.json()) as { docId: string }).docId;
  const filed = await local(`/workspaces/${ownBoard}/docs:attach`, {
    method: 'POST',
    body: JSON.stringify({ docId }),
  });
  expect(filed.status, await filed.clone().text()).toBe(200);
  share = await mintAccessShare(base, { ...access, shareLinks: h.shareLinks }, ownBoard);
});

afterAll(async () => {
  await h.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('progress', () => {
  it('a board agent marks a comment working, as itself', async () => {
    const token = await mint(ownBoard);
    const id = await personThread();
    const res = await asAgent(token, threadPath(id, 'progress'), { state: 'working' });
    expect(res.status, await res.clone().text()).toBe(200);
    const t = await readThread(id);
    expect(t.progress?.state).toBe('working');
    expect(t.progress?.by.id).toBe(AGENT);
  });

  it('a share visitor is refused, and the thread carries no mark', async () => {
    const id = await personThread();
    const res = await asVisitor(threadPath(id, 'progress'), {
      state: 'working',
      author: { id: 'guest-alice', name: 'Alice', kind: 'guest' },
    });
    expect(res.status).toBe(403);
    // The role rule refuses first; the route's own visitor check is behind it.
    expect(((await res.json()) as { error: string }).error).toBe('owner_only');
    expect((await readThread(id)).progress).toBeUndefined();
  });

  it('a token for another board is refused, and the thread carries no mark', async () => {
    const token = await mint(otherBoard);
    const id = await personThread();
    const res = await asAgent(token, threadPath(id, 'progress'), { state: 'working' });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe('out_of_board_token_scope');
    expect((await readThread(id)).progress).toBeUndefined();
  });
});

describe('withdraw and its undo', () => {
  it('a board agent withdraws its own ask and puts it back', async () => {
    const token = await mint(ownBoard);
    const filed = await asAgent(token, `/workspaces/${ownBoard}/docs/${docId}/threads/by_find`, {
      text: 'Open at 9:00 or 9:30?',
      find: 'Riverbend opens at nine.',
      review: { shape: 'review', headline: 'Riverbend opening hour' },
    });
    expect(filed.status, await filed.clone().text()).toBe(200);
    const { thread } = (await filed.json()) as { thread: ThreadOut };
    const commentId = thread.comments[0]?.id;
    expect(commentId).toBeString();

    // Refused first: neither a share visitor nor another board's token moves it.
    const visitor = await asVisitor(threadPath(thread.id, 'withdraw'), {
      commentId,
      author: { id: 'guest-alice', name: 'Alice', kind: 'guest' },
    });
    expect(visitor.status).toBe(403);
    expect(((await visitor.json()) as { error: string }).error).toBe('owner_only');
    const other = await asAgent(await mint(otherBoard), threadPath(thread.id, 'withdraw'), {
      commentId,
    });
    expect(other.status).toBe(403);
    expect(((await other.json()) as { error: string }).error).toBe('out_of_board_token_scope');
    // Another agent on the same board may not take this agent's ask back.
    const peer = await asAgent(
      await mint(ownBoard, 'agent-saltmarsh'),
      threadPath(thread.id, 'withdraw'),
      { commentId },
    );
    expect(peer.status).toBe(403);
    expect(((await peer.json()) as { error: string }).error).toBe('not_your_ask');
    expect((await readThread(thread.id)).comments[0]?.review?.withdrawnAt).toBeUndefined();

    const out = await asAgent(token, threadPath(thread.id, 'withdraw'), { commentId });
    expect(out.status, await out.clone().text()).toBe(200);
    expect((await readThread(thread.id)).comments[0]?.review?.withdrawnAt).toBeNumber();

    const back = await asAgent(token, threadPath(thread.id, 'withdraw/undo'), { commentId });
    expect(back.status, await back.clone().text()).toBe(200);
    expect((await readThread(thread.id)).comments[0]?.review?.withdrawnAt).toBeUndefined();
  });
});

describe('summary', () => {
  it('a board agent reaches the summarizer; a share visitor does not', async () => {
    const token = await mint(ownBoard);
    const id = await personThread();
    // This server runs with no summarizer, so reaching it answers 503.
    const agent = await asAgent(token, threadPath(id, 'summary'), {});
    expect(agent.status, await agent.clone().text()).toBe(503);
    const visitor = await asVisitor(threadPath(id, 'summary'), {});
    expect(visitor.status).toBe(403);
    expect(((await visitor.json()) as { error: string }).error).toBe('owner_only');
  });

  it('a board agent may not force a paid regeneration', async () => {
    const token = await mint(ownBoard);
    const id = await personThread();
    const forced = await asAgent(token, threadPath(id, 'summary'), { force: true });
    expect(forced.status).toBe(403);
    expect(((await forced.json()) as { error: string }).error).toBe('force_not_available');
  });
});
