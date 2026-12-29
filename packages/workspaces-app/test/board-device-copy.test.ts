/**
 * A board opened before on this device shows its tasks from the copy kept
 * there, then becomes exactly what the server says (`board-device-copy.ts`).
 *
 * Driven through the real boot with a fake socket and server and a copy store
 * in memory. The board's data stays held until a case hands it over, so what
 * is on screen before that can only have come from the copy.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import type { EarlyReads } from '../src/board/board-early-reads.ts';
import { CACHE_WHO_KEY, type CachedDoc, type DocCacheStore } from '../src/doc-cache.ts';
import {
  ALICE,
  BOB,
  NOW,
  OLD,
  RECORD,
  WS,
  answerAlice,
  board,
  copyOf,
  memoryStore,
  open,
  reports,
  row,
  server,
  shown,
  stateOf,
} from './board-device-copy-harness.ts';
import { settle } from './boot-harness.ts';

beforeEach(() => answerAlice());
afterEach(() => {
  document.body.innerHTML = '';
});

describe('a board with a copy on this device', () => {
  it("shows the copy's tasks before any of the board's data, then the server's", async () => {
    const { sockets, location } = await open(memoryStore(copyOf(OLD())).store);
    for (const title of ['Survey the pilings', 'Paint the ferry', 'Order new rope']) {
      expect(shown()).toContain(title);
    }
    // The live doc holds none of it, so the server is never told of a copy.
    expect(sockets.first().ydoc.getMap('tasks').size).toBe(0);

    // Closed, the board was rebuilt whole (new client ids), one task was
    // renamed, one archived, one removed and one added.
    sockets
      .first()
      .syncWith(
        stateOf(
          board([
            row('t-1', 'Survey the ferry steps'),
            row('t-2', 'Paint the ferry', { archivedAt: NOW }),
            row('t-4', 'Hang the Riverbend sign'),
          ]),
        ),
      );
    await settle();
    expect(shown()).toContain('Survey the ferry steps');
    expect(shown()).toContain('Hang the Riverbend sign');
    for (const gone of ['Survey the pilings', 'Paint the ferry', 'Order new rope']) {
      expect(shown()).not.toContain(gone);
    }
    expect(location.reloads.count).toBe(0);
  });

  it('ends on the page a load with no copy ends on, header and open task included', async () => {
    const url = `https://board.test/workspaces/${WS}/tasks?task=t-1`;
    const now = stateOf(board([row('t-1', 'Survey the ferry steps'), row('t-5', 'Mend the net')]));
    const page = () => document.getElementById('board-root')?.innerHTML;
    const panel = () => document.getElementById('board-detail')?.textContent ?? '';
    const without = await open(memoryStore().store, { url });
    without.sockets.first().syncWith(now);
    await settle();
    expect(panel()).toContain('Survey the ferry steps');
    const plain = page();
    const old = board(
      [row('t-1', 'Survey the pilings', { status: 'in-progress', assignee: 'Bob' })],
      [{ id: 'g-1', title: 'Close the old pier' }],
    );
    const withCopy = await open(memoryStore(copyOf(old)).store, { url });
    expect(panel()).toContain('Survey the pilings');
    expect(shown()).toContain('Close the old pier');
    withCopy.sockets.first().syncWith(now);
    await settle();
    expect(page()).toBe(plain);
  });

  it('empties when the server says the board is empty', async () => {
    const { sockets } = await open(memoryStore(copyOf(OLD())).store);
    expect(shown()).toContain('Survey the pilings');
    sockets.first().syncWith(stateOf(new Y.Doc()));
    await settle();
    expect(shown()).not.toContain('Survey the pilings');
  });

  it('keeps the copy up through a change sent before the whole state', async () => {
    const { sockets } = await open(memoryStore(copyOf(OLD())).store);
    const live = board([row('t-1', 'Survey the ferry steps')]);
    const lone = new Y.Doc();
    lone.getMap('tasks').set('t-9', row('t-9', 'Mend the net'));
    sockets.first().broadcast(stateOf(lone));
    await settle();
    expect(shown()).toContain('Survey the pilings');
    expect(reports()).toEqual([]);
    Y.applyUpdate(live, stateOf(lone));
    sockets.first().syncWith(stateOf(live));
    await settle();
    expect(shown()).toContain('Mend the net');
    expect(shown()).not.toContain('Survey the pilings');
  });

  it('is not reported loaded by a change that beats the copy and the whole state', async () => {
    const { sockets } = await open(memoryStore().store);
    const lone = new Y.Doc();
    lone.getMap('tasks').set('t-9', row('t-9', 'Mend the net'));
    sockets.first().broadcast(stateOf(lone));
    await settle();
    expect(shown()).toContain('Mend the net');
    expect(reports()).toEqual([]);
    sockets.first().syncWith(stateOf(OLD()));
    await settle();
    expect(reports()).toHaveLength(1);
  });

  it('is replaced by the early copy too, when that is what comes first', async () => {
    let arrive: (b: ArrayBuffer) => void = () => {};
    const early: EarlyReads = {
      session: Promise.resolve(ALICE),
      record: Promise.resolve(RECORD),
      doc: new Promise((resolve) => {
        arrive = resolve;
      }),
    };
    await open(memoryStore(copyOf(OLD())).store, { early });
    expect(shown()).toContain('Survey the pilings');
    arrive(new Uint8Array(stateOf(board([row('t-1', 'Survey the ferry steps')]))).buffer);
    await settle();
    expect(shown()).toContain('Survey the ferry steps');
    expect(shown()).not.toContain('Order new rope');
    expect(reports()).toHaveLength(1);
    expect(reports()[0]).toMatchObject({ earlyCopy: 'device', snapshot: 'used' });
  });
});

describe("the load report of a board drawn from the device's copy", () => {
  it("times the server's list, and says apart when the copy was up", async () => {
    const { sockets } = await open(memoryStore(copyOf(OLD())).store);
    expect(shown()).toContain('Survey the pilings');
    // Old rows on screen are not the content the report times.
    expect(reports()).toEqual([]);
    sockets.first().syncWith(stateOf(OLD()));
    await settle();
    expect(reports()).toHaveLength(1);
    const said = reports()[0] as Record<string, number>;
    expect(said).toMatchObject({ earlyCopy: 'device', snapshot: 'none' });
    expect(said.msToContent).toBe(said.msToFirstProjection);
    expect(said.msToDeviceCopy).toBeTypeOf('number');
    expect(said.msToDeviceCopy).toBeLessThanOrEqual(said.msToContent ?? 0);
  });

  it('says nothing of a copy that was never drawn', async () => {
    const { sockets } = await open(memoryStore().store);
    sockets.first().syncWith(stateOf(OLD()));
    await settle();
    expect(reports()[0]).toMatchObject({ earlyCopy: 'none' });
    expect(reports()[0]).not.toHaveProperty('msToDeviceCopy');
  });
});

describe('who a copy is shown to', () => {
  it('nobody else: another identity sees none of it, and it is deleted', async () => {
    const { map, store } = memoryStore(copyOf(OLD()));
    server.on('/api/auth/session', BOB);
    const { sockets, storage } = await open(store);
    expect(document.getElementById('board')).not.toBeNull();
    expect(shown()).not.toContain('Survey the pilings');
    expect(map.size).toBe(0);
    expect(storage.values.get(CACHE_WHO_KEY)).toBe('user:u-bob');
    sockets.first().syncWith(stateOf(OLD()));
    await settle();
    expect(shown()).toContain('Survey the pilings');
  });

  it('nor one kept under another name that a clear did not reach', async () => {
    await open(memoryStore(copyOf(OLD(), 'user:u-bob')).store);
    expect(document.getElementById('board')).not.toBeNull();
    expect(shown()).not.toContain('Survey the pilings');
  });

  it('nor a reader the session did not name', async () => {
    server.on('/api/auth/session', {}, 500);
    await open(memoryStore(copyOf(OLD())).store);
    expect(document.getElementById('board')).not.toBeNull();
    expect(shown()).not.toContain('Survey the pilings');
  });

  it.each([401, 403, 404])('nobody when the server answers %i, and it is deleted', async (code) => {
    const { map, store } = memoryStore(copyOf(OLD()));
    server.on(`/workspaces/${WS}`, { error: 'no' }, code);
    await open(store);
    expect(document.getElementById('board')).not.toBeNull();
    expect(shown()).not.toContain('Survey the pilings');
    expect(map.size).toBe(0);
  });

  it('nobody on a retired board, and it is deleted', async () => {
    const { map, store } = memoryStore(copyOf(OLD()));
    server.on(`/workspaces/${WS}`, { workspace: { ...RECORD.workspace, retiredAt: NOW } });
    await open(store);
    expect(shown()).not.toContain('Survey the pilings');
    expect(map.size).toBe(0);
  });

  it('is taken down when the reader is off the board before its data came', async () => {
    const { map, store } = memoryStore(copyOf(OLD()));
    const { sockets } = await open(store);
    expect(shown()).toContain('Survey the pilings');
    server.on(`/workspaces/${WS}`, { error: 'no' }, 403);
    // The handshake was refused: closed, having never opened.
    sockets.first().moveTo('closed');
    await settle();
    expect(shown()).not.toContain('Survey the pilings');
    expect(map.size).toBe(0);
  });

  it('asks after a socket that cannot connect once, not on every try', async () => {
    const { sockets } = await open(memoryStore(copyOf(OLD())).store);
    const asked = () => server.calls.filter((c) => c.url.includes('?format=json')).length;
    const before = asked();
    for (let i = 0; i < 4; i++) {
      sockets.first().moveTo('connecting');
      sockets.first().moveTo('closed');
      await settle();
    }
    expect(asked()).toBe(before + 1);
    // Opened and lost since: worth asking again.
    for (const s of ['open', 'closed', 'connecting', 'closed'] as const) sockets.first().moveTo(s);
    await settle();
    expect(asked()).toBe(before + 2);
  });

  it('stays up when the socket was only cut', async () => {
    const { map, store } = memoryStore(copyOf(OLD()));
    const { sockets } = await open(store);
    sockets.first().moveTo('closed');
    await settle();
    expect(shown()).toContain('Survey the pilings');
    expect(map.size).toBe(1);
  });
});

describe('a store that fails', () => {
  const failing: Array<[string, () => Promise<CachedDoc | null>]> = [
    ['never answers', () => new Promise(() => {})],
    ['throws', () => Promise.reject(new Error('blocked'))],
    [
      'holds bytes that are no doc',
      async () => ({ ...copyOf(OLD()), state: new Uint8Array([9, 9]) }),
    ],
  ];
  it.each(failing)('that %s leaves the board to load as it does without one', async (_, get) => {
    const { sockets, location } = await open({ ...memoryStore().store, get });
    expect(document.getElementById('board')).not.toBeNull();
    sockets.first().syncWith(stateOf(OLD()));
    await settle();
    expect(shown()).toContain('Survey the pilings');
    expect(reports()[0]).toMatchObject({ earlyCopy: 'none' });
    expect(location.reloads.count).toBe(0);
  });

  it('that answers after the first paint still shows its copy, and after the sync does not', async () => {
    const late = (): { store: DocCacheStore; answer: () => void } => {
      let answer = (): void => {};
      const get = () =>
        new Promise<CachedDoc | null>((resolve) => {
          answer = () => resolve(copyOf(OLD()));
        });
      return { store: { ...memoryStore().store, get }, answer: () => answer() };
    };
    const first = late();
    await open(first.store);
    expect(shown()).not.toContain('Survey the pilings');
    first.answer();
    await settle();
    expect(shown()).toContain('Survey the pilings');

    const second = late();
    const { sockets } = await open(second.store);
    sockets.first().syncWith(stateOf(board([row('t-1', 'Survey the ferry steps')])));
    second.answer();
    await settle();
    expect(shown()).toContain('Survey the ferry steps');
    expect(shown()).not.toContain('Order new rope');
  });
});
