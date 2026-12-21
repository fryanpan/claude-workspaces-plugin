/**
 * The board boots from what its page already asked for, and asks for itself
 * whatever did not come.
 *
 * Driven through the real boot with a fake socket and server: each case hands
 * the boot settled or held promises, as the page's own script would leave
 * them (`server/src/board-first-reads.ts`).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { bootBoard } from '../src/board/board-app.ts';
import { type EarlyReads, seedBoardDoc, takeEarlyReads } from '../src/board/board-early-reads.ts';
import {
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
const NOW = 1_700_000_000_000;
const RECORD = { workspace: { id: WS, name: 'Harborlight', goals: [], createdAt: NOW } };
const SESSION = { authenticated: false, canWrite: true };

/** The board doc's bytes, as the server's snapshot carries them. */
function snapshot(title = 'Survey the pilings'): ArrayBuffer {
  const doc = new Y.Doc();
  doc.transact(() => {
    const ws = doc.getMap('workspace');
    ws.set('id', WS);
    ws.set('name', 'Harborlight');
    ws.set('goals', [{ id: 'g-1', title: 'Open the Saltmarsh pier' }]);
    doc.getMap('tasks').set('t-1', {
      id: 't-1',
      title,
      status: 'todo',
      assignee: 'Kiln',
      goal: 'g-1',
      order: 1,
      after: [],
      links: [],
      transitions: [],
      bodyDocId: 'task:t-1',
      createdAt: NOW,
      updatedAt: NOW,
    });
  });
  return new Uint8Array(Y.encodeStateAsUpdate(doc)).buffer;
}

const early = (over: Partial<EarlyReads> = {}): EarlyReads => ({
  session: Promise.resolve(SESSION),
  record: Promise.resolve(RECORD),
  doc: Promise.resolve(snapshot()),
  ...over,
});

function start(sockets: FakeSockets, reads: EarlyReads | null): Promise<void> {
  document.body.innerHTML = '<div id="board-root"></div>';
  return bootBoard({
    document,
    location: fakeLocation(`https://board.test/workspaces/${WS}/tasks`),
    history: fakeHistory(),
    localStorage: fakeStorage({ 'feedback-user-name': 'Kiln' }),
    window: new EventTarget(),
    connect: sockets.connect,
    early: reads,
  });
}

const asked = (part: string): number => server.calls.filter((c) => c.url.includes(part)).length;
const shown = (): string => document.getElementById('board')?.textContent ?? '';

beforeEach(() => {
  server.reset();
  server.on('/api/auth/session', SESSION);
  server.on(`/workspaces/${WS}`, RECORD);
  server.on(`/workspaces/${WS}/agents`, { agents: [] });
  server.on(`/workspaces/${WS}/review-items`, { items: [] });
  server.on(`/workspaces/${WS}/settings`, {});
});

afterEach(() => {
  document.body.innerHTML = '';
});

describe('a board boots from the reads its page made', () => {
  it('shows its tasks with no request of its own for them and no socket sync', async () => {
    const sockets = fakeSockets();
    await start(sockets, early());
    await settle();
    expect(shown()).toContain('Survey the pilings');
    expect(asked('?format=json')).toBe(0);
    // The socket is still opened: it is what keeps the board live.
    expect(sockets.opened).toHaveLength(1);
    // And the load is reported as shown, once, before any sync.
    const reports = server.calls.filter((c) => c.url.includes('/load-reports'));
    expect(reports).toHaveLength(1);
    expect(reports[0]?.body).toMatchObject({ msToFirstProjection: expect.any(Number) });
    sockets.first().sync();
    await settle();
    expect(asked('/load-reports')).toBe(1);
  });

  it('shows a change the socket brings after the seed', async () => {
    const sockets = fakeSockets();
    await start(sockets, early());
    const client = sockets.first();
    const tasks = client.ydoc.getMap('tasks');
    tasks.set('t-1', { ...(tasks.get('t-1') as object), title: 'Survey the ferry steps' });
    client.sync();
    await settle();
    expect(shown()).toContain('Survey the ferry steps');
    expect(shown()).not.toContain('Survey the pilings');
  });

  it('asks again for each read that failed, and waits for the socket', async () => {
    const sockets = fakeSockets();
    const failed = Promise.resolve(null);
    await start(sockets, early({ session: failed, record: failed, doc: failed }));
    await settle();
    expect(asked('?format=json')).toBe(1);
    expect(asked('/api/auth/session')).toBeGreaterThan(0);
    expect(document.title).toContain('Harborlight');
    expect(shown()).not.toContain('Survey the pilings');
    expect(asked('/load-reports')).toBe(0);
    Y.applyUpdate(sockets.first().ydoc, new Uint8Array(snapshot()));
    sockets.first().sync();
    await settle();
    expect(shown()).toContain('Survey the pilings');
  });
});

describe('seeding the board doc', () => {
  const client = () => fakeSockets().connect('wss://board.test/y');

  it('leaves a snapshot out, and stops it, once the socket has opened', async () => {
    const c = client();
    let stopped = 0;
    let arrive: (b: ArrayBuffer) => void = () => {};
    const doc = new Promise<ArrayBuffer>((r) => {
      arrive = r;
    });
    const seeded = seedBoardDoc(
      c,
      early({
        doc,
        stop: () => {
          stopped += 1;
        },
      }),
    );
    c.moveTo('open');
    expect(stopped).toBe(1);
    arrive(snapshot());
    expect(await seeded).toBe(false);
    expect(c.ydoc.getMap('tasks').size).toBe(0);
  });

  it("applies a snapshot as the socket's own, so the client does not send it back", async () => {
    const c = client();
    const origins: unknown[] = [];
    c.ydoc.on('update', (_u: Uint8Array, origin: unknown) => origins.push(origin));
    expect(await seedBoardDoc(c, early())).toBe(true);
    expect(origins).toEqual([c.ws]);
    expect(c.ydoc.getMap('tasks').size).toBe(1);
  });

  it('ignores bytes that are not a doc', async () => {
    const c = client();
    const junk = new Uint8Array([9, 9, 9, 9]).buffer;
    expect(await seedBoardDoc(c, early({ doc: Promise.resolve(junk) }))).toBe(false);
    expect(await seedBoardDoc(c, null)).toBe(false);
  });

  it("hands the page's reads out once", () => {
    const reads = early();
    const win = { __cwEarly: reads };
    expect(takeEarlyReads(win)).toBe(reads);
    expect(takeEarlyReads(win)).toBeNull();
  });
});
