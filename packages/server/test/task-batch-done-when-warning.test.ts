/**
 * `create_tasks` files a row with no done-when lines, and says so.
 *
 * A row with no lines has nothing gating its move to done, and the agent that filed
 * it is the one who can still add them. So the batch route creates the row
 * and answers `warnings: [{index, taskId, text}]` naming it. Driven through
 * the real route, because the route is what drops or forwards a field.
 * Fixtures are synthetic.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ServerHandle, createServer } from '../src/server.ts';
import { missingDoneWhenWarning } from '../src/task-create.ts';

const AGENT = { id: 'agent-harborlight', name: 'Harborlight', kind: 'known', color: '#888888' };

interface Warning {
  index: number;
  taskId: string;
  text: string;
}
interface BatchResult {
  tasks: Array<{ id: string; title: string }>;
  failures: unknown[];
  warnings?: Warning[];
}

let handle: ServerHandle;
let dataDir: string;
let base: string;

beforeAll(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'task-batch-done-when-'));
  handle = createServer({ port: 0, dataDir });
  base = `http://127.0.0.1:${handle.port}`;
});
afterAll(async () => {
  await handle.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

const post = async <T>(path: string, body: unknown): Promise<T> => {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  expect(res.ok, `${res.status} ${await res.clone().text()}`).toBe(true);
  return res.json() as Promise<T>;
};

async function batch(tasks: unknown[]): Promise<BatchResult> {
  const { workspace } = await post<{ workspace: { id: string } }>('/workspaces', {
    name: 'riverbend',
  });
  return post<BatchResult>(`/workspaces/${workspace.id}/tasks/batch`, { author: AGENT, tasks });
}

const idOf = (res: BatchResult, title: string) =>
  res.tasks.find((t) => t.title === title)?.id ?? '';

describe('create_tasks warns on a row with no done-when lines', () => {
  it('creates the row and names it in warnings', async () => {
    const res = await batch([{ title: 'Rebuild the index' }]);
    expect(res.failures).toEqual([]);
    const taskId = idOf(res, 'Rebuild the index');
    expect(taskId).not.toBe('');
    expect(res.warnings).toHaveLength(1);
    expect(res.warnings?.[0]).toMatchObject({ index: 0, taskId });
    // The text names the task and both ways to fix it.
    expect(res.warnings?.[0]?.text).toContain(taskId);
    expect(res.warnings?.[0]?.text).toContain('rewrite_task');
    expect(res.warnings?.[0]?.text).toContain('doneWhen');
  });

  it('answers no warnings when the row has lines', async () => {
    const res = await batch([
      { title: 'Rebuild the index', doneWhen: [{ text: 'The nightly job reads the new index.' }] },
    ]);
    expect(res.failures).toEqual([]);
    expect(res.tasks).toHaveLength(1);
    expect(res.warnings).toBeUndefined();
  });

  it('in a batch, flags only the rows missing lines, by the index sent', async () => {
    const res = await batch([
      { title: 'Has lines', doneWhen: [{ text: 'The export button reads Export.' }] },
      { title: 'No lines' },
      { title: 'Empty list', doneWhen: [] },
      { title: 'Also has lines', doneWhen: [{ text: 'The launch note is posted.' }] },
    ]);
    expect(res.failures).toEqual([]);
    expect(res.tasks).toHaveLength(4);
    expect(res.warnings?.map((w) => [w.index, w.taskId])).toEqual([
      [1, idOf(res, 'No lines')],
      [2, idOf(res, 'Empty list')],
    ]);
  });

  it('keeps the sent index when an earlier row fails', async () => {
    const res = await batch([{ title: 'Bad row', needs: 'Decision' }, { title: 'No lines' }]);
    expect(res.failures).toHaveLength(1);
    expect(res.warnings?.map((w) => [w.index, w.taskId])).toEqual([[1, idOf(res, 'No lines')]]);
  });

  it('does not warn on a decision, which its answer closes', async () => {
    const res = await batch([
      {
        title: 'Which cache size should the nightly rebuild use?',
        body: 'Which cache size should the nightly rebuild use? At stake: a full pass reads the index once, and halving the cache makes it read twice and adds an hour. Blocked until answered: the rollout.',
        needs: 'decision',
        assignee: 'Alice',
        options: [{ label: 'Keep it' }, { label: 'Halve it' }],
      },
      { title: 'Plain row' },
    ]);
    expect(res.failures).toEqual([]);
    expect(res.tasks).toHaveLength(2);
    expect(res.warnings?.map((w) => w.taskId)).toEqual([idOf(res, 'Plain row')]);
  });
});

describe('missingDoneWhenWarning', () => {
  it('reads the stored row: lines, none, empty, decision', () => {
    expect(missingDoneWhenWarning(0, { id: 't-1', doneWhen: [{}] })).toBeUndefined();
    expect(missingDoneWhenWarning(3, { id: 't-2' })).toMatchObject({ index: 3, taskId: 't-2' });
    expect(missingDoneWhenWarning(0, { id: 't-3', doneWhen: [] })?.taskId).toBe('t-3');
    expect(missingDoneWhenWarning(0, { id: 't-4', needs: 'decision' })).toBeUndefined();
  });
});
