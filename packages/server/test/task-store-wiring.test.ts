import { afterEach, describe, expect, it } from 'bun:test';
import {
  createRewriteTaskBody,
  wireTaskClocks,
  wireTaskEventStreams,
  wireTaskStoreReaders,
} from '../src/task-store-wiring.ts';
import type { Task } from '../src/tasks.ts';
import { type WiringStores, wiringStores } from './wiring-stores.ts';

let s: WiringStores | null = null;
afterEach(() => {
  s?.close();
  s = null;
});

function newTask(store: WiringStores, title: string): Task {
  const board = store.taskStore.createWorkspace('Saltmarsh');
  const created = store.taskStore.createTask(board.id, { title });
  if (!created.ok) throw new Error('create failed');
  return created.task;
}

describe('wireTaskEventStreams', () => {
  it('scores a new task and broadcasts its event on the board channel', () => {
    s = wiringStores('task-store-wiring');
    const scored: string[] = [];
    const heard: Array<{ channel: string; event: string }> = [];
    s.sse.tap((channel, event) => heard.push({ channel, event }));
    wireTaskEventStreams({
      taskStore: s.taskStore,
      sse: s.sse,
      scoreEffortEstimate: (task) => scored.push(task.title),
    });
    const task = newTask(s, 'Chart the Riverbend crossing');
    expect(scored).toEqual(['Chart the Riverbend crossing']);
    expect(heard).toContainEqual({ channel: `ws~${task.workspaceId}`, event: 'task.created' });
  });
});

describe('wireTaskStoreReaders', () => {
  it("answers the store's thread-ask count from the row's own body doc", () => {
    s = wiringStores('task-store-wiring');
    const task = newTask(s, 'Survey the harbour wall');
    const peeked: string[] = [];
    const peek = s.docStore.peekThreads.bind(s.docStore);
    s.docStore.peekThreads = (docId, opts) => {
      peeked.push(docId);
      return peek(docId, opts);
    };
    // Unwired, the store answers zero without asking the doc store.
    expect(s.taskStore.openThreadAsks(task.id)).toBe(0);
    expect(peeked).toEqual([]);
    wireTaskStoreReaders(s);
    expect(s.taskStore.openThreadAsks(task.id)).toBe(0);
    expect(peeked).toEqual([`task:${task.id}`]);
    expect(s.docStore.onContentRevision).toBeFunction();
  });
});

describe('createRewriteTaskBody', () => {
  it('writes the body through the task doc and records who edited it', () => {
    s = wiringStores('task-store-wiring');
    const events: string[] = [];
    s.taskStore.onEvent((ev) => events.push(ev.type));
    const rewrite = createRewriteTaskBody(s);
    const task = newTask(s, 'Draft the tide table');
    const res = rewrite(task, 'Alice can read the tide table so that Bob sails on time.', {
      actor: { id: 'alice', name: 'Alice' },
    });
    expect(res).toEqual({ ok: true });
    expect(s.taskStore.getTask(task.id)?.body).toContain('read the tide table');
    expect(events).toContain('task.body_edited');
  });
});

describe('wireTaskClocks', () => {
  it('builds a scheduler and an archiver whose passes find nothing to do', async () => {
    s = wiringStores('task-store-wiring');
    const { taskScheduler, doneArchiver } = wireTaskClocks({
      ...s,
      opts: {},
      spawnerAgentId: undefined,
      runOutputSource: () => ({ files: () => null }),
    });
    expect(taskScheduler.tick()).toEqual([]);
    expect(await doneArchiver.tick()).toEqual([]);
    taskScheduler.stop();
    doneArchiver.stop();
  });
});
