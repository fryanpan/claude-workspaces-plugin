/**
 * Done tasks archive themselves a day after they go done, unless something on
 * them is still open, and an open board sees the row go without a reload.
 *
 * Driven through a real server: the sweep is the one the timer runs
 * (`archiveDoneTasks`), its clock is injected, and the board is read through
 * a real Yjs socket. All names are fictional.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Task } from '@claude-workspaces/core/task-wire';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import { type ServerHandle, createServer } from '../src/server.ts';
import {
  AUTO_ARCHIVE_REASON,
  DONE_ARCHIVE_DELAY_MS,
  DoneTaskArchiver,
  doneSince,
} from '../src/task-auto-archive.ts';
import { setTaskSchedule } from '../src/task-scheduler.ts';
import { waitFor } from './wait-for.ts';

const AGENT = { id: 'agent-harborlight', name: 'Harborlight Builder', kind: 'agent' };
const MSG_SYNC = 0;

/** A real Yjs client on the board's room, as an open board page holds one. */
function connectBoard(url: string, headers: Record<string, string>) {
  const ydoc = new Y.Doc();
  const ws = new WebSocket(url, { headers } as unknown as string[]);
  ws.binaryType = 'arraybuffer';
  ws.addEventListener('open', () => {
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MSG_SYNC);
    syncProtocol.writeSyncStep1(enc, ydoc);
    ws.send(encoding.toUint8Array(enc));
  });
  ws.addEventListener('message', (ev) => {
    const dec = decoding.createDecoder(new Uint8Array(ev.data as ArrayBuffer));
    if (decoding.readVarUint(dec) !== MSG_SYNC) return;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MSG_SYNC);
    syncProtocol.readSyncMessage(dec, enc, ydoc, ws);
    if (encoding.length(enc) > 1) ws.send(encoding.toUint8Array(enc));
  });
  const row = (id: string) =>
    ydoc.getMap('tasks').get(id) as { archivedAt?: number; title?: string } | undefined;
  return { ws, row };
}

describe('done tasks archive themselves', () => {
  let dataDir: string;
  let h: ServerHandle;
  let base: string;
  let ws: string;
  let now = Date.now();

  const local = (path: string, body: unknown) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      headers: { host: `localhost:${h.port}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const task = (id: string): Task => {
    const t = h.tasks.getTask(id);
    if (!t) throw new Error(`no task ${id}`);
    return t;
  };
  const doneTask = (title: string): string => {
    const made = h.tasks.createTask(ws, { title, assignee: AGENT.name, actor: AGENT });
    if (!made.ok) throw new Error('create refused');
    const moved = h.tasks.transition(made.task.id, 'done', { actor: AGENT });
    expect(moved.ok).toBe(true);
    return made.task.id;
  };

  beforeAll(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'task-auto-archive-'));
    h = createServer({
      port: 0,
      dataDir,
      // The timer never fires on its own here; every pass is the test's.
      doneArchive: { now: () => now, tickMs: 3_600_000 },
    });
    base = `http://127.0.0.1:${h.port}`;
    ws = h.tasks.createWorkspace('Harborlight').id;
  });

  afterAll(async () => {
    await h.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('archives a done task with nothing open once the delay has passed, and not before', async () => {
    now = Date.now();
    const id = doneTask('Chart the Riverbend channel');
    now += DONE_ARCHIVE_DELAY_MS - 60_000;
    expect(await h.archiveDoneTasks()).not.toContain(id);
    expect(task(id).archivedAt).toBeUndefined();

    now += 120_000;
    expect(await h.archiveDoneTasks()).toContain(id);
    expect(task(id).archivedAt).toBeDefined();
    expect(task(id).archiveReason).toBe(AUTO_ARCHIVE_REASON);
    // Still a row the store resolves: soft, never deleted.
    expect(h.tasks.listTasks(ws, { includeArchived: true }).map((t) => t.id)).toContain(id);
  });

  it('keeps a done task with an unanswered review item, an open thread or a schedule', async () => {
    now = Date.now();
    const plain = doneTask('Plain finished work');
    const withItem = doneTask('Finished, with a question');
    const added = h.tasks.addReviewItem(
      withItem,
      { shape: 'review', headline: 'Read the Saltmarsh plan', detail: 'Is the route right?' },
      { actor: AGENT },
    );
    expect(added.ok).toBe(true);

    const withThread = doneTask('Finished, with a comment');
    const opened = await local(`/workspaces/${ws}/docs/task:${withThread}/threads`, {
      author: AGENT,
      text: 'One more thing on the tide table',
      anchor: { kind: 'doc' },
    });
    expect(opened.status, await opened.clone().text()).toBe(200);

    const rule = doneTask('Weekly harbour check');
    expect(
      setTaskSchedule(h.tasks, rule, {
        rule: { kind: 'every', everyMs: 7 * DONE_ARCHIVE_DELAY_MS },
        armedAt: now,
      }).ok,
    ).toBe(true);

    now += DONE_ARCHIVE_DELAY_MS + 60_000;
    const archived = await h.archiveDoneTasks();
    // The control: the same pass archives the row with nothing open.
    expect(archived).toContain(plain);
    expect(archived).not.toContain(withItem);
    expect(archived).not.toContain(withThread);
    expect(archived).not.toContain(rule);
    for (const id of [withItem, withThread, rule]) expect(task(id).archivedAt).toBeUndefined();
  });

  it('keeps a done task whose item is held, still being judged, or waiting on its filer', async () => {
    now = Date.now();
    const withItem = (title: string): { id: string; itemId: string } => {
      const id = doneTask(title);
      const added = h.tasks.addReviewItem(
        id,
        { shape: 'review', headline: `Check ${title}`, detail: 'Is the Riverbend route right?' },
        { actor: AGENT },
      );
      if (!added.ok) throw new Error('item refused');
      return { id, itemId: added.item.id };
    };
    const held = withItem('Held question');
    const heldJudged = h.tasks.recordReviewJudgement(
      held.id,
      held.itemId,
      { at: now, verdict: 'held', reason: 'no options named' },
      { actor: AGENT },
    );
    expect(heldJudged.ok).toBe(true);
    const pending = withItem('Question being judged');
    expect(
      h.tasks.recordReviewJudgement(
        pending.id,
        pending.itemId,
        { at: now, verdict: 'pending', reason: '' },
        { actor: AGENT },
      ).ok,
    ).toBe(true);
    const waiting = withItem('Question asked back');
    expect(
      h.tasks.requestMoreInfoOnReview(waiting.id, waiting.itemId, 'Which channel do you mean?', {
        actor: { id: 'user-alice', name: 'Alice', kind: 'person' },
        threadId: 'th-riverbend-q1',
      }).ok,
    ).toBe(true);
    // Each of the three is off the queue, which is why `open` alone missed them.
    for (const t of [pending, waiting]) expect(h.tasks.reviewState(t.id)?.open).toBe(0);

    const answered = withItem('Withdrawn question');
    expect(h.tasks.withdrawReviewItem(answered.id, answered.itemId, { actor: AGENT }).ok).toBe(
      true,
    );

    now += DONE_ARCHIVE_DELAY_MS + 60_000;
    const archived = await h.archiveDoneTasks();
    for (const t of [held, pending, waiting]) expect(archived).not.toContain(t.id);
    // The control: a withdrawn item is not an unanswered one.
    expect(archived).toContain(answered.id);
  });

  it('keeps a schedule instance, whose rule dates its next run from it', async () => {
    now = Date.now();
    const rule = h.tasks.createTask(ws, {
      title: 'Daily tide log',
      assignee: AGENT.name,
      actor: AGENT,
    });
    if (!rule.ok) throw new Error('create refused');
    const instance = h.tasks.createTask(ws, {
      title: 'Daily tide log',
      assignee: AGENT.name,
      actor: AGENT,
      recurrenceOf: { taskId: rule.task.id, occurrenceAt: now },
    });
    if (!instance.ok) throw new Error('create refused');
    expect(h.tasks.transition(instance.task.id, 'done', { actor: AGENT }).ok).toBe(true);
    const control = doneTask('One-off tide log');

    now += DONE_ARCHIVE_DELAY_MS + 60_000;
    const archived = await h.archiveDoneTasks();
    expect(archived).toContain(control);
    expect(archived).not.toContain(instance.task.id);
  });

  it('an automatic archive is not board activity, so it does not re-arm the ready-work wake', async () => {
    now = Date.now();
    const id = doneTask('Quiet board work');
    // Not done, so the pass leaves it for the person's archive below.
    const made = h.tasks.createTask(ws, { title: 'Hand-archived quiet work', actor: AGENT });
    if (!made.ok) throw new Error('create refused');
    const board = () => h.tasks.getWorkspace(ws)?.lastBoardActivityAt ?? 0;
    const before = board();

    now += DONE_ARCHIVE_DELAY_MS + 60_000;
    // Past the reading's millisecond, so a stamp from the pass could not tie it.
    await waitFor(() => Date.now() > before, { describe: 'the clock to pass the reading' });
    expect(await h.archiveDoneTasks()).toContain(id);
    expect(board()).toBe(before);
    // The control: a person's archive does move the board's activity clock.
    const byHand = h.tasks.archiveTask(made.task.id, { actor: AGENT });
    expect(byHand.ok && byHand.changed).toBe(true);
    expect(board()).toBeGreaterThan(before);
  });

  it('unarchive restores an automatically archived task, which stays restored', async () => {
    now = Date.now();
    const id = doneTask('Buoy survey');
    now += DONE_ARCHIVE_DELAY_MS + 60_000;
    expect(await h.archiveDoneTasks()).toContain(id);

    const restored = h.tasks.unarchiveTask(id, { actor: AGENT });
    expect(restored.ok && restored.changed).toBe(true);
    expect(task(id).archivedAt).toBeUndefined();
    expect(h.tasks.listTasks(ws).map((t) => t.id)).toContain(id);

    // The next passes leave it alone: the restore was a person's decision.
    now += DONE_ARCHIVE_DELAY_MS * 3;
    expect(await h.archiveDoneTasks()).not.toContain(id);
    expect(task(id).archivedAt).toBeUndefined();

    // Going done again makes it a candidate again, a day later.
    expect(h.tasks.transition(id, 'in-progress', { actor: AGENT }).ok).toBe(true);
    expect(h.tasks.transition(id, 'done', { actor: AGENT }).ok).toBe(true);
    const doneAgain = doneSince(task(id));
    now = doneAgain + DONE_ARCHIVE_DELAY_MS + 60_000;
    expect(await h.archiveDoneTasks()).toContain(id);
  });

  it('an open board sees the row archived without a reload', async () => {
    now = Date.now();
    const id = doneTask('Dredge the Harborlight basin');
    const page = connectBoard(`ws://127.0.0.1:${h.port}/workspaces/${ws}/y`, {
      host: `localhost:${h.port}`,
    });
    try {
      await waitFor(() => page.row(id)?.title === 'Dredge the Harborlight basin', {
        describe: 'the open board to hold the done row',
      });
      expect(page.row(id)?.archivedAt).toBeUndefined();

      now += DONE_ARCHIVE_DELAY_MS + 60_000;
      expect(await h.archiveDoneTasks()).toContain(id);
      await waitFor(() => page.row(id)?.archivedAt !== undefined, {
        describe: 'the open board to see the row archived',
      });
    } finally {
      page.ws.close();
    }
  });

  it("keeps an automatic archive off agents' streams, while pages still hear it", async () => {
    now = Date.now();
    const auto = doneTask('Auto-archived buoy log');
    const byHand = doneTask('Hand-archived buoy log');
    const agent = await collectStream(base, ws, 'agent-saltmarsh');
    const pageStream = await collectStream(base, ws);
    try {
      // The control: an archive a person makes still reaches the agent.
      expect(h.tasks.archiveTask(byHand, { actor: AGENT }).ok).toBe(true);
      now += DONE_ARCHIVE_DELAY_MS + 60_000;
      expect(await h.archiveDoneTasks()).toContain(auto);
      await waitFor(() => pageStream.text().includes(auto) && agent.text().includes(byHand), {
        describe: 'the page to hear the automatic archive and the agent the manual one',
      });
      expect(pageStream.text()).toContain(byHand);
      expect(agent.text()).not.toContain(auto);
    } finally {
      agent.close();
      pageStream.close();
    }
  });
});

/** The board's event stream, keeping every byte. With `agentId` it is the
 *  stream an agent's MCP child holds; without, a browser tab's. */
async function collectStream(base: string, ws: string, agentId?: string) {
  const controller = new AbortController();
  const query = agentId ? `?agentId=${encodeURIComponent(agentId)}` : '';
  const res = await fetch(`${base}/workspaces/${ws}/events:stream${query}`, {
    signal: controller.signal,
    headers: { accept: 'text/event-stream' },
  });
  expect(res.ok).toBe(true);
  let buf = '';
  const reader = res.body?.getReader();
  const decoder = new TextDecoder();
  void (async () => {
    try {
      while (reader) {
        const { done, value } = await reader.read();
        if (done) return;
        buf += decoder.decode(value, { stream: true });
      }
    } catch {
      // Aborted by close().
    }
  })();
  return { text: () => buf, close: () => controller.abort() };
}

describe('the sweep, on its own', () => {
  const doneRow = (over: Partial<Task> = {}): Task =>
    ({
      id: 't-1',
      workspaceId: 'w-1',
      title: 'Riverbend',
      status: 'done',
      transitions: [{ ts: 1_000, from: 'todo', to: 'done', by: AGENT }],
      updatedAt: 5_000,
      ...over,
    }) as unknown as Task;

  it('dates a row from its last move to done, not its last edit', () => {
    expect(doneSince(doneRow())).toBe(1_000);
    expect(doneSince(doneRow({ transitions: [] }))).toBe(5_000);
  });

  it('archives only what qualifies, and one throwing row does not stop the rest', async () => {
    const rows = [
      doneRow({ id: 'a' }),
      doneRow({ id: 'b' }),
      doneRow({ id: 'c', status: 'in-progress' }),
    ];
    const archived: string[] = [];
    const sweep = new DoneTaskArchiver({
      listWorkspaces: () => [{ id: 'w-1' }] as never,
      listTasks: () => rows,
      reviewState: (id) => {
        if (id === 'a') throw new Error('unreadable');
        return { open: 0, held: 0, unreadable: 0 };
      },
      listReviewItems: () => [],
      openThreadCount: () => 0,
      archiveTask: (id) => {
        archived.push(id);
        return { ok: true, task: rows[0] as Task, changed: true };
      },
      now: () => 1_000 + DONE_ARCHIVE_DELAY_MS,
      report: () => {},
    });
    expect(await sweep.tick()).toEqual(['b']);
    expect(archived).toEqual(['b']);
  });

  it('archives at most its cap per pass and leaves the rest for the next', async () => {
    const rows = ['a', 'b', 'c'].map((id) => doneRow({ id }));
    const done = new Set<string>();
    const sweep = new DoneTaskArchiver({
      listWorkspaces: () => [{ id: 'w-1' }] as never,
      listTasks: () => rows.filter((r) => !done.has(r.id)),
      reviewState: () => ({ open: 0, held: 0, unreadable: 0 }),
      listReviewItems: () => [],
      openThreadCount: () => 0,
      archiveTask: (id) => {
        done.add(id);
        return { ok: true, task: rows[0] as Task, changed: true };
      },
      now: () => 1_000 + DONE_ARCHIVE_DELAY_MS,
      maxPerTick: 2,
    });
    expect(await sweep.tick()).toEqual(['a', 'b']);
    expect(await sweep.tick()).toEqual(['c']);
  });
});
