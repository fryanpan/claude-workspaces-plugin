/**
 * Giving a task to an agent that will not hear about it says so.
 *
 * The rule on its own first, where the clock and the roster are values, then
 * the routes behind `assign_task`, `create_tasks` and `spin_off_task` on a
 * real server.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ServerHandle, createServer } from '../src/server.ts';
import {
  type AssigneeReachDeps,
  type Handover,
  assigneeWarning,
} from '../src/task-assignee-reach.ts';
import { listenFrames } from './sse-frames.ts';
import { waitFor } from './wait-for.ts';

const ALICE = { id: 'agent-alice', name: 'Alice', kind: 'agent' };

describe('assigneeWarning', () => {
  const NOW = 1_000_000_000;
  const STALE = 45 * 60_000;
  const deps = (over: Partial<AssigneeReachDeps> = {}): AssigneeReachDeps => ({
    attachments: () => [],
    listening: () => false,
    resolveAgentId: () => null,
    isPerson: () => false,
    leadAgentId: () => undefined,
    staleAfterMs: () => STALE,
    now: () => NOW,
    ...over,
  });
  const attached = (agentId: string, agoMs: number) => ({
    agentId,
    lastHeartbeat: NOW - agoMs,
    lastToolCallAt: NOW - agoMs - 1,
  });
  const to = (assignee: string, over: Partial<Handover> = {}): Handover => ({
    workspaceId: 'w-1',
    assignee,
    author: ALICE,
    ...over,
  });

  it('says nothing for an attached agent that is away but seen inside the window', () => {
    const d = deps({ attachments: () => [attached('agent-riverbend', STALE - 1)] });
    expect(assigneeWarning(to('Riverbend'), d)).toBeUndefined();
  });

  it('warns for an attachment left by a session long gone, and says how long', () => {
    const d = deps({ attachments: () => [attached('agent-riverbend', 21 * 24 * 3_600_000)] });
    const said = assigneeWarning(to('Riverbend'), d) ?? '';
    expect(said).toContain('"Riverbend"');
    expect(said).toContain('21d ago');
  });

  it('an open stream is enough, however old the clocks and with no attachment', () => {
    const listening = (_: string, id: string) => id === 'agent-riverbend';
    const old = [attached('agent-riverbend', STALE * 10)];
    expect(
      assigneeWarning(to('Riverbend'), deps({ listening, attachments: () => old })),
    ).toBeUndefined();
    expect(assigneeWarning(to('Riverbend'), deps({ listening }))).toBeUndefined();
    // Somebody else's stream says nothing about this agent.
    expect(assigneeWarning(to('Saltmarsh'), deps({ listening }))).toBeDefined();
  });

  it('finds the attachment through the roster when the name has changed', () => {
    const ids: Record<string, string> = {
      'Old Riverbend': 'agent-riverbend',
      'agent-riverbend': 'agent-riverbend',
    };
    const d = deps({
      attachments: () => [attached('agent-riverbend', 0)],
      resolveAgentId: (x) => ids[x] ?? null,
    });
    expect(assigneeWarning(to('Old Riverbend'), d)).toBeUndefined();
    expect(assigneeWarning(to('Saltmarsh'), d)).toBeDefined();
  });

  it('says nothing for a person, the reserved words, or the caller', () => {
    const d = deps({ isPerson: (_, name) => name === 'Bob' });
    for (const quiet of [
      to('human'),
      to('agent'),
      to('Bob'),
      to('Harborlight', { assigneeKind: 'person' }),
      to('alice'),
      to('agent-alice'),
    ]) {
      expect(assigneeWarning(quiet, d)).toBeUndefined();
    }
  });

  it('calls the board lead an agent, and an undeclared name unknown', () => {
    const d = deps({ leadAgentId: () => 'agent-riverbend' });
    const lead = assigneeWarning(to('agent-riverbend'), d) ?? '';
    expect(lead).toContain('not attached to this board');
    const unknown = assigneeWarning(to('Saltmarsh'), d) ?? '';
    expect(unknown).toContain('does not know the name "Saltmarsh"');
  });

  it('reads an undeclared name on a decision as a person, and a declared agent as one', () => {
    const decision = { needs: 'decision' };
    expect(assigneeWarning(to('Saltmarsh', decision), deps())).toBeUndefined();
    expect(
      assigneeWarning(to('Saltmarsh', { ...decision, assigneeKind: 'agent' }), deps()),
    ).toContain('not attached to this board');
  });
});

describe('the routes that give a task to somebody', () => {
  let handle: ServerHandle;
  let dataDir: string;
  let base: string;
  let ws: string;

  const post = async <T>(path: string, body: unknown): Promise<T> => {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(res.ok, `${res.status} ${await res.clone().text()}`).toBe(true);
    return res.json() as Promise<T>;
  };
  const board = async (name: string): Promise<string> =>
    (await post<{ workspace: { id: string } }>('/workspaces', { name })).workspace.id;
  const attach = (workspaceId: string, agentId: string, agentName: string) =>
    post(`/workspaces/${workspaceId}/agents`, {
      agentId,
      agentName,
      runtime: 'claude-code-local',
    });

  interface Batch {
    tasks: Array<{ id: string; title: string }>;
    warnings?: Array<{ index: number; taskId: string; text: string }>;
  }
  const doneWhen = [{ text: 'The page shows the new title.' }];
  const create = (tasks: unknown[]) =>
    post<Batch>(`/workspaces/${ws}/tasks/batch`, { author: ALICE, tasks });
  const newTask = async (): Promise<string> =>
    (await create([{ title: 'Rename the page', doneWhen }])).tasks[0]?.id ?? '';
  const assign = async (assignee: string, assigneeKind?: string) => {
    const taskId = await newTask();
    const res = await post<{ changed: boolean; task: { assignee: string }; warning?: string }>(
      `/workspaces/${ws}/tasks/${taskId}/assignee`,
      { assignee, author: ALICE, ...(assigneeKind ? { assigneeKind } : {}) },
    );
    return { taskId, ...res };
  };

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'assignee-reach-'));
    handle = createServer({ port: 0, dataDir });
    base = `http://127.0.0.1:${handle.port}`;
    ws = await board('Reach');
    await attach(ws, 'agent-alice', 'Alice');
    await attach(ws, 'agent-riverbend', 'Riverbend');
    // Attached somewhere else on this server, and never here.
    await attach(await board('Elsewhere'), 'agent-saltmarsh', 'Saltmarsh');
  });
  afterAll(async () => {
    await handle.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('an attached agent gets its event, and the caller gets no warning', async () => {
    const abort = new AbortController();
    const res = await fetch(`${base}/workspaces/${ws}/events:stream?agentId=agent-riverbend`, {
      headers: { accept: 'text/event-stream' },
      signal: abort.signal,
    });
    expect(res.status).toBe(200);
    const stream = listenFrames(res);
    try {
      const handed = await assign('Riverbend', 'agent');
      expect(handed.warning).toBeUndefined();
      await waitFor(
        () =>
          stream.frames.some(
            (f) => f.event === 'task.assigned' && f.data?.taskId === handed.taskId,
          ),
        { describe: 'task.assigned on the new owner’s stream' },
      );
    } finally {
      abort.abort();
      await stream.stop();
    }
  });

  it('an unattached agent still gets the task, and the caller is told it was not told', async () => {
    const handed = await assign('Harborlight', 'agent');
    expect(handed.changed).toBe(true);
    expect(handed.task.assignee).toBe('Harborlight');
    expect(handed.warning).toContain('"Harborlight" is not attached to this board');
  });

  it('an unknown name is called unknown, and an agent on another board reads the same', async () => {
    const madeUp = (await assign('Harborlight')).warning ?? '';
    const elsewhere = (await assign('Saltmarsh')).warning ?? '';
    expect(madeUp).toContain('does not know the name "Harborlight"');
    expect(elsewhere).toBe(madeUp.replace('Harborlight', 'Saltmarsh'));
  });

  it('a person and the caller itself get no warning', async () => {
    expect((await assign('human')).warning).toBeUndefined();
    expect((await assign('Bob', 'person')).warning).toBeUndefined();
    expect((await assign('Alice')).warning).toBeUndefined();
  });

  it('a batch create names only the row whose owner will not hear', async () => {
    const res = await create([
      { title: 'Mine', doneWhen },
      { title: 'Attached', assignee: 'Riverbend', doneWhen },
      { title: 'Not attached', assignee: 'Harborlight', assigneeKind: 'agent', doneWhen },
      { title: 'A person', assignee: 'Bob', assigneeKind: 'person', doneWhen },
    ]);
    expect(res.tasks).toHaveLength(4);
    expect(res.warnings?.map((w) => [w.index, w.taskId])).toEqual([
      [2, res.tasks.find((t) => t.title === 'Not attached')?.id ?? ''],
    ]);
    expect(res.warnings?.[0]?.text).toContain('not attached to this board');
  });

  it('a single create and a thread spun off into a task answer it too', async () => {
    const one = await post<{ warning?: string }>(`/workspaces/${ws}/tasks`, {
      title: 'Check the link',
      assignee: 'Harborlight',
      assigneeKind: 'agent',
      author: ALICE,
    });
    expect(one.warning).toContain('not attached to this board');

    const source = await newTask();
    const spun = await post<{ thread: { id: string } }>(
      `/workspaces/${ws}/docs/${encodeURIComponent(`task:${source}`)}/threads`,
      { author: ALICE, text: 'Split this out.', anchor: { kind: 'subject' } },
    );
    const promote = (taskId: string, threadId: string, assignee: string) =>
      post<{ warning?: string }>(
        `/workspaces/${ws}/docs/${encodeURIComponent(`task:${taskId}`)}/threads/${threadId}/promote`,
        { author: ALICE, assignee, assigneeKind: 'agent' },
      );
    expect((await promote(source, spun.thread.id, 'Harborlight')).warning).toContain(
      'not attached to this board',
    );
    expect((await promote(source, spun.thread.id, 'Riverbend')).warning).toBeUndefined();
  });
});
