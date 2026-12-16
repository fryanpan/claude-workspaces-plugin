import { afterEach, describe, expect, it } from 'bun:test';
import { BOARD_FEEDBACK_DOC_ID } from '../src/doc-ids.ts';
import { createWorkspacesOfMember } from '../src/workspaces-of-member.ts';
import { type WiringStores, wiringStores } from './wiring-stores.ts';

let s: WiringStores | null = null;
afterEach(() => {
  s?.close();
  s = null;
});

function lookup(store: WiringStores, linked: Record<string, string[]> = {}) {
  return createWorkspacesOfMember({
    taskStore: store.taskStore,
    docStore: store.docStore,
    dataDir: store.dataDir,
    shareWorkspacesOf: (docId) => linked[docId] ?? [],
    resolveWorkspaceForDoc: (docId) => linked[docId]?.[0] ?? null,
  });
}

describe('createWorkspacesOfMember', () => {
  it('answers a task, its body doc and its board doc with the task’s board', () => {
    s = wiringStores('workspaces-of-member');
    const board = s.taskStore.createWorkspace('Harborlight');
    const created = s.taskStore.createTask(board.id, { title: 'Moor the ferry' });
    if (!created.ok) throw new Error('create failed');
    const of = lookup(s);
    expect(of('tasks', created.task.id)).toEqual([board.id]);
    expect(of('docs', `task:${created.task.id}`)).toEqual([board.id]);
    expect(of('docs', `ws:${board.id}`)).toEqual([board.id]);
    expect(of('tasks', 't-nobody')).toEqual([]);
    expect(of('unknown-collection', created.task.id)).toEqual([]);
  });

  it('puts the board feedback doc on every board and a linked doc on its boards', () => {
    s = wiringStores('workspaces-of-member');
    const a = s.taskStore.createWorkspace('Riverbend');
    const b = s.taskStore.createWorkspace('Saltmarsh');
    const of = lookup(s, { 'd-tides': [b.id] });
    expect([...of('docs', BOARD_FEEDBACK_DOC_ID)].sort()).toEqual([a.id, b.id].sort());
    expect(of('docs', 'd-tides')).toEqual([b.id]);
    expect(of('docs', 'd-unfiled')).toEqual([]);
  });
});
