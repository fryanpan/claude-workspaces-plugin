/**
 * A board booted for real with a copy in this browser and its data held: what
 * `board-device-copy.test.ts` and `board-device-copy-links.test.ts` share.
 */
import * as Y from 'yjs';
import { bootBoard } from '../src/board/board-app.ts';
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

export const server: FakeServer = installFakeServer();
installFakeEventSource();
installFakeBeacon();

export const WS = 'w-harbor';
const KEY = `ws:${WS}`;
export const NOW = 1_700_000_000_000;
export const GOALS = [{ id: 'g-1', title: 'Open the Saltmarsh pier' }];
export const RECORD = { workspace: { id: WS, name: 'Harborlight', goals: GOALS, createdAt: NOW } };
export const ALICE = {
  authenticated: true,
  canWrite: true,
  user: { id: 'u-alice', name: 'Alice' },
};
export const BOB = { authenticated: true, canWrite: true, user: { id: 'u-bob', name: 'Bob' } };

export const row = (id: string, title: string, over: object = {}) => ({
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
export function board(rows: ReturnType<typeof row>[], goals: object[] = GOALS): Y.Doc {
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
export const stateOf = (doc: Y.Doc): Uint8Array => Y.encodeStateAsUpdate(doc);

export const OLD = () =>
  board([
    row('t-1', 'Survey the pilings'),
    row('t-2', 'Paint the ferry'),
    row('t-3', 'Order new rope'),
  ]);

export const copyOf = (doc: Y.Doc, who = 'user:u-alice'): CachedDoc => ({
  who,
  state: stateOf(doc),
  serverStateVector: Y.encodeStateVector(doc),
  meta: { docType: 'code', sourceUrl: '', workspaceId: '', relPath: '', diffTarget: '' },
  savedAt: NOW,
});

export function memoryStore(kept?: CachedDoc) {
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

export interface Opened {
  sockets: FakeSockets;
  location: FakeLocation;
  storage: ReturnType<typeof fakeStorage>;
  window: EventTarget;
}

export async function open(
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

export const shown = (): string => document.getElementById('board')?.textContent ?? '';
type Report = Record<string, unknown>;
export const reports = (): Report[] =>
  server.calls.filter((c) => c.url.includes('/load-reports')).map((c) => c.body as Report);

/** The server's answers to Alice, before a case changes any. */
export function answerAlice(goals: object[] = GOALS): void {
  server.reset();
  server.on('/api/auth/session', ALICE);
  server.on(`/workspaces/${WS}`, { workspace: { ...RECORD.workspace, goals } });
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
}
