import { afterEach, describe, expect, it } from 'bun:test';
import { CollabRooms } from '../src/collab-rooms.ts';
import { startShareSweep } from '../src/share-sweep.ts';
import { type WiringStores, wiringStores } from './wiring-stores.ts';

let s: WiringStores | null = null;
afterEach(() => {
  s?.close();
  s = null;
});

describe('startShareSweep', () => {
  it('asks the agent grants which members lapsed, and runs with no shares configured', () => {
    s = wiringStores('share-sweep');
    let asked = 0;
    const { sweepDeadShares, shareSweep } = startShareSweep({
      collabRooms: new CollabRooms(),
      docStore: s.docStore,
      sse: s.sse,
      shares: null,
      boardWidgetGrantFor: () => null,
      agentGrantTokens: {
        lapsedMemberKeys: () => {
          asked += 1;
          return ['alice@example.com'];
        },
      },
      collabMemberOf: () => true,
    });
    clearInterval(shareSweep);
    expect(() => sweepDeadShares()).not.toThrow();
    expect(asked).toBe(1);
  });
});
