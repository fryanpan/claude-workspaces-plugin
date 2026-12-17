import { afterEach, describe, expect, it } from 'bun:test';
import { wireDispatches } from '../src/dispatch-wiring.ts';
import { DEFAULT_PARALLELISM_CAP } from '../src/tasks.ts';
import { type WiringStores, wiringStores } from './wiring-stores.ts';

let s: WiringStores | null = null;
afterEach(() => {
  s?.close();
  s = null;
});

describe('wireDispatches', () => {
  it('reads a new board at the default cap, every slot free', () => {
    s = wiringStores('dispatch-wiring');
    const wired = wireDispatches({ dataDir: s.dataDir, taskStore: s.taskStore, opts: {} });
    const board = s.taskStore.createWorkspace('Harborlight');
    const view = wired.parallelismCapView(board.id);
    expect(view).toMatchObject({
      cap: DEFAULT_PARALLELISM_CAP,
      isDefault: true,
      inUse: 0,
      free: DEFAULT_PARALLELISM_CAP,
      holders: [],
    });
    expect(wired.parallelismCapView('w-gone')).toBeUndefined();
    wired.dispatches.stop();
  });

  it('names holders by agent and title, and summarises a cap read', () => {
    s = wiringStores('dispatch-wiring');
    const wired = wireDispatches({ dataDir: s.dataDir, taskStore: s.taskStore, opts: {} });
    expect(
      wired.holdersClause([
        { taskId: 't-1', title: 'Riverbend ferry', agentName: 'Alice' },
        { taskId: 't-2' },
      ]),
    ).toBe('Alice on "Riverbend ferry", an unnamed agent on t-2');
    expect(wired.capSummary({ cap: 3 })).toEqual({ value: 3 });
    expect(wired.capSummary({})).toEqual({ value: DEFAULT_PARALLELISM_CAP });
    wired.dispatches.stop();
  });
});
