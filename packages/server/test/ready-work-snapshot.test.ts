import { afterEach, describe, expect, it } from 'bun:test';
import { wireDispatches } from '../src/dispatch-wiring.ts';
import { createReadyWorkSnapshot } from '../src/ready-work-snapshot.ts';
import { type WiringStores, wiringStores } from './wiring-stores.ts';

let s: WiringStores | null = null;
afterEach(() => {
  s?.close();
  s = null;
});

describe('createReadyWorkSnapshot', () => {
  it('reads a board: its lead, the rows it considered, and the cap it was trimmed to', () => {
    s = wiringStores('ready-work-snapshot');
    const wired = wireDispatches({ dataDir: s.dataDir, taskStore: s.taskStore, opts: {} });
    const snapshot = createReadyWorkSnapshot({ ...s, ...wired });
    const board = s.taskStore.createWorkspace('Harborlight', { leadAgentId: 'lead-1' });
    const created = s.taskStore.createTask(board.id, { title: 'Saltmarsh survey' });
    if (!created.ok) throw new Error('task not created');

    const read = snapshot(s.taskStore.getWorkspace(board.id) ?? board);
    expect(read).toMatchObject({
      workspaceId: board.id,
      leadAgentId: 'lead-1',
      retired: false,
      considered: 1,
    });
    expect(read.parallelismCap).toEqual(wired.capSummary(wired.parallelismCapView(board.id) ?? {}));
    wired.dispatches.stop();
  });
});
