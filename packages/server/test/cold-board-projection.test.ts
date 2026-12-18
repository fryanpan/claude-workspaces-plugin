/**
 * A board whose doc left memory: agent news does not load it back, and
 * whoever loads it next reads the current board.
 *
 * An agent's heartbeat names no task row, but on an evicted board it reloaded
 * the board doc and projected every row, archived ones included, on the
 * server's one thread. Now it leaves the doc on disk, so every way back into
 * memory has to bring the board up to date itself. The page here is a real
 * socket, because that is the load nothing else follows up.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ServerHandle, createServer } from '../src/server.ts';
import { workspaceDocId } from '../src/task-projection.ts';
import { signIn } from './auth-widget-token-harness.ts';
import { type Page, openPage } from './collab-core-page.ts';
import { waitFor } from './wait-for.ts';
import { seedBoard } from './workspace-seed.ts';

const LEAD = { id: 'agent-harborlight', name: 'Harborlight', kind: 'agent' };
const LATE = { id: 'agent-saltmarsh', name: 'Saltmarsh', kind: 'agent' };

type Row = { title?: string; ownerKind?: string };

describe('a board that left memory', () => {
  let dataDir: string;
  let h: ServerHandle;
  let base: string;
  let ws: string;
  let taskId: string;
  const pages: Page[] = [];

  const post = async (path: string, body: unknown): Promise<Response> => {
    const res = await fetch(`${base}/workspaces/${ws}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(res.status, `${path}: ${await res.clone().text()}`).toBe(200);
    return res;
  };
  const attach = (who: typeof LEAD) =>
    post('/agents', { agentId: who.id, agentName: who.name, runtime: 'claude-code-local' });
  const resident = () => h.docStore.peek(workspaceDocId(ws)) !== undefined;
  const evict = () => {
    h.docStore.evictDoc(workspaceDocId(ws));
    expect(resident()).toBe(false);
  };
  const openBoard = (cookie?: string): Page => {
    const url = `${base.replace('http', 'ws')}/workspaces/${ws}/y`;
    const page = openPage(url, base, cookie ? { cookie } : {});
    pages.push(page);
    return page;
  };
  const rowOn = (page: Page) => page.ydoc.getMap('tasks').get(taskId) as Row | undefined;

  beforeAll(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'cold-board-'));
    h = createServer({ port: 0, dataDir, emailCodeSignIn: true, collabCoreDefault: true });
    base = `http://127.0.0.1:${h.port}`;
  });

  afterAll(async () => {
    for (const p of pages) p.close();
    await h.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    ws = await seedBoard(base, { name: 'Riverbend' });
    await attach(LEAD);
    const res = await post('/tasks', {
      title: 'Alice can read the tide table so that she sails on time',
      assignee: LATE.name,
      author: LEAD,
    });
    taskId = ((await res.json()) as { task: { id: string } }).task.id;
  });

  it('is not loaded or projected by a heartbeat', async () => {
    evict();
    const before = { ...h.projection.rowStats };
    await post(`/agents/${LEAD.id}/heartbeat`, {});
    expect(resident()).toBe(false);
    expect(h.projection.rowStats).toEqual(before);

    // Control: an event that names a row does load and project this board.
    await post(`/tasks/${taskId}/title`, { title: 'Bob can read the tide table', author: LEAD });
    expect(resident()).toBe(true);
    expect(h.projection.rowStats.rowsProjected).toBeGreaterThan(before.rowsProjected);
  });

  it('reaches the next page with the agents that came and went meanwhile', async () => {
    const ownerKind = () =>
      (h.docStore.get(workspaceDocId(ws))?.ydoc.getMap('tasks').get(taskId) as Row).ownerKind;
    expect(ownerKind()).toBe('unknown');
    evict();
    await attach(LATE);
    expect(resident()).toBe(false);

    const page = openBoard();
    await page.ready;
    expect(rowOn(page)?.ownerKind).toBe('agent');

    // And the other way, read by the server rather than by a page.
    evict();
    h.tasks.detachAgent(ws, LATE.id);
    expect(resident()).toBe(false);
    expect(ownerKind()).toBe('unknown');
  });

  it('stays live and guarded for the page that loaded it', async () => {
    evict();
    const page = openBoard();
    await page.ready;
    await post(`/tasks/${taskId}/title`, { title: 'Bob can read the tide table', author: LEAD });
    await waitFor(() => rowOn(page)?.title === 'Bob can read the tide table', {
      describe: 'the new title on the open page',
    });
    await attach(LATE);
    await waitFor(() => rowOn(page)?.ownerKind === 'agent', {
      describe: 'the attached owner on the open page',
    });
  });

  it('credits a board brought up to date on load to the server, not to who opened it', async () => {
    const docId = workspaceDocId(ws);
    const since = (seq: number) =>
      h.docHistory
        .versions(docId)
        .slice(seq)
        .filter((v) => v.kind !== 'base');
    const cookie = await signIn(base, 'alice@example.com');
    evict();
    await attach(LATE);
    const before = h.docHistory.versions(docId).length;
    const worked = h.docStore.lastContentChangeFor(docId);
    const page = openBoard(cookie);
    await page.ready;
    expect(rowOn(page)?.ownerKind).toBe('agent');
    expect(since(before).map((v) => v.author)).toEqual([{ kind: 'server', via: 'board-load' }]);
    // Nor does the stall check read it as somebody working.
    expect(h.docStore.lastContentChangeFor(docId)).toBe(worked);
    page.close();
    await waitFor(() => h.docStore.peek(docId)?.conns.size === 0, { describe: 'the page to go' });

    // Alice's own rename is what loads the board this time. Saltmarsh
    // comes back meanwhile, which moves another row, and that is not hers.
    evict();
    h.tasks.detachAgent(ws, LATE.id);
    const second = await post('/tasks', {
      title: 'Riverbend ropes',
      assignee: LATE.name,
      author: LEAD,
    });
    const otherId = ((await second.json()) as { task: { id: string } }).task.id;
    evict();
    await attach(LATE);
    const cold = h.docHistory.versions(docId).length;
    const res = await fetch(`${base}/workspaces/${ws}/tasks/${taskId}/title`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, origin: base },
      body: JSON.stringify({ title: 'Renamed by Alice' }),
    });
    expect(res.status).toBe(200);
    const [load, rename, ...rest] = since(cold);
    expect(rest).toEqual([]);
    expect(load?.author).toEqual({ kind: 'server', via: 'board-load' });
    expect(rename?.author).toMatchObject({ kind: 'person', via: 'task-projection' });
    expect(rename?.author.id).toBeDefined();
    const rowAt = (seq: number, id: string) => {
      const { doc } = h.docHistory.read(docId, { seq });
      const row = doc.getMap('tasks').get(id) as Row;
      doc.destroy();
      return row;
    };
    expect(rowAt(load?.seq ?? -1, otherId).ownerKind).toBe('agent');
    expect(rowAt(load?.seq ?? -1, taskId).title).not.toBe('Renamed by Alice');
    expect(rowAt(rename?.seq ?? -1, taskId).title).toBe('Renamed by Alice');
  });

  it('reverts a write a page forges before any event reaches the board', async () => {
    // Signed in, because a page that is not has its writes dropped unread.
    const cookie = await signIn(base, 'alice@example.com');
    evict();
    const page = openBoard(cookie);
    await page.ready;
    const real = rowOn(page);
    const board = h.docStore.peek(workspaceDocId(ws))?.ydoc.getMap('tasks');
    let landed = false;
    board?.observe((ev) => {
      if (ev.keysChanged.has('t-forged') && board.has('t-forged')) landed = true;
    });
    page.ydoc.getMap('tasks').set(taskId, { ...real, title: 'Forged' });
    page.ydoc.getMap('tasks').set('t-forged', { title: 'Forged' });
    await waitFor(() => landed && !page.ydoc.getMap('tasks').has('t-forged'), {
      describe: 'the forged row taken by the server, then reverted on the page',
    });
    expect(rowOn(page)?.title).toBe(real?.title);
  });
});
