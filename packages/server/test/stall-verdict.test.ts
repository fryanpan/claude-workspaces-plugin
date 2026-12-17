import { afterEach, describe, expect, it } from 'bun:test';
import { wireDispatches } from '../src/dispatch-wiring.ts';
import { createStallVerdict } from '../src/stall-verdict.ts';
import { type WiringStores, wiringStores } from './wiring-stores.ts';

let s: WiringStores | null = null;
afterEach(() => {
  s?.close();
  s = null;
});

const DAY = 24 * 60 * 60 * 1000;

/** One board with one in-progress row an agent holds. */
function boardWithOneRow(stores: WiringStores) {
  const board = stores.taskStore.createWorkspace('Harborlight');
  const created = stores.taskStore.createTask(board.id, {
    title: 'Riverbend ferry timetable',
    assignee: 'builder-1',
    assigneeKind: 'agent',
  });
  if (!created.ok) throw new Error('task not created');
  stores.taskStore.transition(created.task.id, 'in-progress', {
    actor: { id: 'builder-1', name: 'builder-1', kind: 'agent' },
  });
  return { board, taskId: created.task.id };
}

describe('createStallVerdict', () => {
  it('calls a fresh in-progress row moving, and the same row a day later stalled', () => {
    s = wiringStores('stall-verdict');
    const stores = s;
    const { dispatches } = wireDispatches({ dataDir: s.dataDir, taskStore: s.taskStore, opts: {} });
    const { board, taskId } = boardWithOneRow(stores);
    let now = Date.now();
    const verdict = createStallVerdict({ ...stores, dispatches, stallNow: () => now });
    const read = () => verdict(stores.taskStore.getWorkspace(board.id) ?? board);

    const fresh = read();
    expect(fresh.considered).toBe(1);
    expect(fresh.stalled).toEqual([]);

    now += DAY;
    expect(read().stalled.map((r) => r.id)).toEqual([taskId]);
    dispatches.stop();
  });

  it('judges quiet against the window it is given', () => {
    s = wiringStores('stall-verdict');
    const stores = s;
    const { dispatches } = wireDispatches({ dataDir: s.dataDir, taskStore: s.taskStore, opts: {} });
    const { board } = boardWithOneRow(stores);
    const now = Date.now() + DAY;
    const verdict = createStallVerdict({
      ...stores,
      dispatches,
      stallNow: () => now,
      stallNudgeQuietMs: 2 * DAY,
    });
    expect(verdict(stores.taskStore.getWorkspace(board.id) ?? board).stalled).toEqual([]);
    dispatches.stop();
  });
});
