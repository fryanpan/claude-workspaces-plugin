import { afterEach, describe, expect, it } from 'bun:test';
import { wireDispatches } from '../src/dispatch-wiring.ts';
import { createStallSnapshot } from '../src/stall-snapshot.ts';
import { createStallVerdict } from '../src/stall-verdict.ts';
import { type WiringStores, wiringStores } from './wiring-stores.ts';

let s: WiringStores | null = null;
afterEach(() => {
  s?.close();
  s = null;
});

const DAY = 24 * 60 * 60 * 1000;

describe('createStallSnapshot', () => {
  it('folds the verdict into the snapshot the nudger wakes on, with no hold to release', async () => {
    s = wiringStores('stall-snapshot');
    const stores = s;
    const wired = wireDispatches({ dataDir: s.dataDir, taskStore: s.taskStore, opts: {} });
    const board = s.taskStore.createWorkspace('Harborlight', { leadAgentId: 'lead-1' });
    const created = s.taskStore.createTask(board.id, {
      title: 'Riverbend ferry timetable',
      assignee: 'builder-1',
      assigneeKind: 'agent',
    });
    if (!created.ok) throw new Error('task not created');
    s.taskStore.transition(created.task.id, 'in-progress', {
      actor: { id: 'builder-1', name: 'builder-1', kind: 'agent' },
    });
    const now = Date.now() + DAY;
    const stallNow = () => now;
    const released: unknown[] = [];
    const { stallSnapshot, readChangedWork } = createStallSnapshot({
      ...stores,
      ...wired,
      stallNow,
      stallVerdict: createStallVerdict({ ...stores, ...wired, stallNow }),
      reviseCallFor: () => 'revise_review_item(...)',
      releaseUnrevisedHold: (item) => {
        released.push(item);
        return true;
      },
    });

    const snap = stallSnapshot(stores.taskStore.getWorkspace(board.id) ?? board);
    expect(snap).toMatchObject({
      workspaceId: board.id,
      leadAgentId: 'lead-1',
      retired: false,
      sessionLive: false,
      considered: 1,
    });
    expect(snap.stalled.map((r) => r.id)).toEqual([created.task.id]);
    expect(snap.held).toBeUndefined();
    expect(released).toEqual([]);
    // No dispatch registered, so no worktree to read ahead.
    expect((await readChangedWork()).size).toBe(0);
    wired.dispatches.stop();
  });
});
