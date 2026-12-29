/**
 * A board opened before on this device shows its tasks from the copy kept
 * there, then becomes exactly what the server says (`board-device-copy.ts`).
 *
 * Driven through the real boot with a fake socket and server and a copy store
 * in memory. The board's data stays held until a case hands it over, so what
 * is on screen before that can only have come from the copy.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { bootBoard } from '../src/board/board-app.ts';
import { WALK_HANDOFF_DEADLINE_MS } from '../src/board/board-deep-links.ts';
import type { EarlyReads } from '../src/board/board-early-reads.ts';
import { CACHE_WHO_KEY, type CachedDoc, type DocCacheStore } from '../src/doc-cache.ts';
import {
  type FakeLocation,
  type FakeServer,
  type FakeSockets,
  fakeHistory,
  fakeLocation,
  fakeSockets,
  fakeStorage,
  installFakeBeacon,
  installFakeEventSource,
  installFakeServer,
  settle,
} from './boot-harness.ts';

const server: FakeServer = installFakeServer();
installFakeEventSource();
installFakeBeacon();

const WS = 'w-harbor';
const KEY = `ws:${WS}`;
const NOW = 1_700_000_000_000;
const GOALS = [{ id: 'g-1', title: 'Open the Saltmarsh pier' }];
const RECORD = { workspace: { id: WS, name: 'Harborlight', goals: GOALS, createdAt: NOW } };
const ALICE = {
  authenticated: true,
  canWrite: true,
  user: { id: 'u-alice', name: 'Alice' },
};
const BOB = { authenticated: true, canWrite: true, user: { id: 'u-bob', name: 'Bob' } };

const row = (id: string, title: string, over: object = {}) => ({
  id,
  title,
  status: 'todo',
  assignee: 'Kiln',
  goal: 'g-1',
  order: 1,
  after: [],
  links: [],
  transitions: [],
  bodyDocId: `task:${id}`,
  createdAt: NOW,
  updatedAt: NOW,
  ...over,
});

/** A board doc of its own build: no two share a client id. */
function board(rows: ReturnType<typeof row>[], goals: object[] = GOALS): Y.Doc {
  const doc = new Y.Doc();
  doc.transact(() => {
    const ws = doc.getMap('workspace');
    ws.set('id', WS);
    ws.set('name', 'Harborlight');
    ws.set('createdAt', NOW);
    ws.set('goals', goals);
    for (const r of rows) doc.getMap('tasks').set(r.id, r);
  });
  return doc;
}
const stateOf = (doc: Y.Doc): Uint8Array => Y.encodeStateAsUpdate(doc);

const OLD = () =>
  board([
    row('t-1', 'Survey the pilings'),
    row('t-2', 'Paint the ferry'),
    row('t-3', 'Order new rope'),
  ]);

const copyOf = (doc: Y.Doc, who = 'user:u-alice'): CachedDoc => ({
  who,
  state: stateOf(doc),
  serverStateVector: Y.encodeStateVector(doc),
  meta: { docType: 'code', sourceUrl: '', workspaceId: '', relPath: '', diffTarget: '' },
  savedAt: NOW,
});

function memoryStore(kept?: CachedDoc) {
  const map = new Map<string, CachedDoc>(kept ? [[KEY, kept]] : []);
  const store: DocCacheStore = {
    get: async (id) => map.get(id) ?? null,
    put: async (id, doc) => void map.set(id, doc),
    append: () => {},
    flush: () => {},
    delete: async (id) => void map.delete(id),
    clear: async () => map.clear(),
  };
  return { map, store };
}

interface Opened {
  sockets: FakeSockets;
  location: FakeLocation;
  storage: ReturnType<typeof fakeStorage>;
  window: EventTarget;
}

async function open(
  store: DocCacheStore,
  opts: {
    who?: string;
    early?: EarlyReads | null;
    url?: string;
    turn?: () => Promise<unknown>;
  } = {},
): Promise<Opened> {
  document.body.innerHTML = '<div id="board-root"></div>';
  const page: Opened = {
    sockets: fakeSockets(),
    location: fakeLocation(opts.url ?? `https://board.test/workspaces/${WS}/tasks`),
    storage: fakeStorage({
      'feedback-user-name': 'Alice',
      [CACHE_WHO_KEY]: opts.who ?? 'user:u-alice',
    }),
    window: new EventTarget(),
  };
  await bootBoard({
    document,
    location: page.location,
    history: fakeHistory(),
    localStorage: page.storage,
    window: page.window,
    connect: page.sockets.connect,
    early: opts.early ?? null,
    copies: store,
  });
  await (opts.turn ?? settle)();
  return page;
}

const shown = (): string => document.getElementById('board')?.textContent ?? '';
type Report = Record<string, unknown>;
const reports = (): Report[] =>
  server.calls.filter((c) => c.url.includes('/load-reports')).map((c) => c.body as Report);

beforeEach(() => {
  server.reset();
  server.on('/api/auth/session', ALICE);
  server.on(`/workspaces/${WS}`, RECORD);
  server.on(`/workspaces/${WS}/agents`, { agents: [] });
  server.on(`/workspaces/${WS}/review-items`, { items: [] });
  server.on(`/workspaces/${WS}/settings`, {});
  server.on(`/workspaces/${WS}/events`, { events: [] });
  server.on(`/workspaces/${WS}/home`, {
    workspaceId: WS,
    lastReadAt: 0,
    since: NOW,
    instructions: '',
    brief: { markdown: '', generatedAt: NOW, source: 'deterministic' },
    generating: false,
  });
});
afterEach(() => {
  vi.useRealTimers();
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

  it('ends on the page a load with no copy ends on', async () => {
    const now = stateOf(board([row('t-1', 'Survey the ferry steps'), row('t-5', 'Mend the net')]));
    const without = await open(memoryStore().store);
    without.sockets.first().syncWith(now);
    await settle();
    const plain = document.getElementById('board')?.innerHTML;
    const old = board([row('t-3', 'Order new rope')], [{ id: 'g-1', title: 'Close the old pier' }]);
    const withCopy = await open(memoryStore(copyOf(old)).store);
    expect(shown()).toContain('Order new rope');
    expect(shown()).toContain('Close the old pier');
    withCopy.sockets.first().syncWith(now);
    await settle();
    expect(document.getElementById('board')?.innerHTML).toBe(plain);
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

  it('opens the item a link names once the server has it, not from the copy', async () => {
    const asked = board([
      row('t-1', 'Which pier first?', { needs: 'decision', assignee: 'human' }),
    ]);
    const { sockets } = await open(memoryStore(copyOf(asked)).store, {
      url: `https://board.test/workspaces/${WS}/home?item=decision%3At-1`,
    });
    const walk = document.getElementById('board-walkthrough');
    expect(walk?.classList.contains('hidden')).toBe(true);
    sockets.first().syncWith(stateOf(asked));
    await settle();
    expect(walk?.classList.contains('hidden')).toBe(false);
  });

  it('opens a linked comment thread at once, since that came from the server', async () => {
    server.on(`/workspaces/${WS}/review-items`, {
      items: [
        {
          kind: 'doc-thread',
          docId: 'd-1',
          threadId: 'th-1',
          title: 'The tide table',
          ask: 'Spring or neap?',
          askedBy: 'Bob',
          since: NOW,
          band: 'declared',
        },
      ],
    });
    await open(memoryStore(copyOf(OLD())).store, {
      url: `https://board.test/workspaces/${WS}/home?item=doc-thread%3Ad-1%3Ath-1`,
    });
    const walk = document.getElementById('board-walkthrough');
    expect(walk?.classList.contains('hidden')).toBe(false);
  });

  it('does not call a linked decision gone while only the copy is up', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const later = board([
      row('t-1', 'Which pier first?', { needs: 'decision', assignee: 'human' }),
    ]);
    // settle() waits on a real timer, so this case turns the fake one instead.
    const running = open(memoryStore(copyOf(OLD())).store, {
      url: `https://board.test/workspaces/${WS}/home?item=decision%3At-1`,
      turn: () => vi.advanceTimersByTimeAsync(10),
    });
    const { sockets } = await running;
    const walk = document.getElementById('board-walkthrough');
    const toast = document.getElementById('board-toast');
    await vi.advanceTimersByTimeAsync(WALK_HANDOFF_DEADLINE_MS + 1);
    expect(toast?.classList.contains('hidden')).toBe(true);
    sockets.first().syncWith(stateOf(later));
    await vi.advanceTimersByTimeAsync(10);
    expect(walk?.classList.contains('hidden')).toBe(false);
    expect(toast?.classList.contains('hidden')).toBe(true);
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
