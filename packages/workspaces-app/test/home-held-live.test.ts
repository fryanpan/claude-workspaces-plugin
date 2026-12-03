/**
 * An open Home gains a doc's held-comments row the moment a commenter's
 * comment is held, and the row opens the doc (board-live-wiring.ts,
 * doc-thread-href.ts).
 *
 * Holding a comment fires no thread event, so the server sends the board's
 * pages a wordless `comments.held` frame (the server half is
 * `packages/server/test/held-comments-live.test.ts`). The row names no
 * thread — `threadId: 'held'` — so opening it must land on the doc itself,
 * not on `?thread=held`, which the doc page answers with "that comment
 * thread is gone". Driven by booting the board and acting on it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type BoardBootEnv, bootBoard } from '../src/board/board-app.ts';
import {
  FakeEventSource,
  type FakeLocation,
  type FakeServer,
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
const DOC = 'd-riverbend';
const NOW = 1_700_000_000_000;

const HELD_ROW = {
  kind: 'doc-thread',
  band: 'unreplied',
  docId: DOC,
  docType: 'markdown',
  threadId: 'held',
  commentId: 'held',
  title: 'Riverbend notes',
  ask: '2 comments wait for an editor to release them to agents.',
  askedBy: 'Commenters',
  since: NOW - 60_000,
  askedAt: NOW - 60_000,
  direct: true,
};

async function bootHome(): Promise<FakeLocation> {
  const sockets = fakeSockets();
  document.body.innerHTML = '<div id="board-root"></div>';
  const location = fakeLocation(`https://board.test/workspaces/${WS}/home`);
  const env: BoardBootEnv = {
    document,
    location,
    history: fakeHistory(),
    localStorage: fakeStorage({ 'feedback-user-name': 'Alice' }),
    window: new EventTarget(),
    connect: sockets.connect,
  };
  const running = bootBoard(env);
  await settle();
  if (sockets.opened.length > 0) sockets.first().sync();
  await running;
  await settle();
  return location;
}

const heldRow = (): HTMLElement | null =>
  [...document.querySelectorAll<HTMLElement>('.board-review-row')].find((r) =>
    r.textContent?.includes('wait for an editor'),
  ) ?? null;

beforeEach(() => {
  server.reset();
  server.on('/api/auth/session', { authenticated: false, canWrite: true });
  server.on(`/workspaces/${WS}`, {
    workspace: { id: WS, name: 'Harborlight', goals: [], createdAt: NOW },
  });
  server.on(`/workspaces/${WS}/agents`, { agents: [] });
  server.on(`/workspaces/${WS}/review-items`, { items: [] });
  server.on(`/workspaces/${WS}/events`, { events: [] });
  server.on(`/workspaces/${WS}/home`, {
    workspaceId: WS,
    lastReadAt: 0,
    since: NOW - 86_400_000,
    instructions: '',
    brief: { markdown: 'Nothing new.', generatedAt: NOW, source: 'deterministic' },
    generating: false,
  });
  server.on(`/workspaces/${WS}/settings`, {});
});

afterEach(() => {
  document.body.innerHTML = '';
});

describe('an open Home and a held comment', () => {
  it('shows the held row when comments.held arrives, with no reload', async () => {
    await bootHome();
    expect(heldRow()).toBeNull();
    server.on(`/workspaces/${WS}/review-items`, { items: [HELD_ROW] });
    FakeEventSource.last().dispatchEvent(new Event('comments.held'));
    await vi.waitFor(() => expect(heldRow()).not.toBeNull());
  });

  it('drops the row when comments.released arrives', async () => {
    server.on(`/workspaces/${WS}/review-items`, { items: [HELD_ROW] });
    await bootHome();
    await vi.waitFor(() => expect(heldRow()).not.toBeNull());
    server.on(`/workspaces/${WS}/review-items`, { items: [] });
    FakeEventSource.last().dispatchEvent(new Event('comments.released'));
    await vi.waitFor(() => expect(heldRow()).toBeNull());
  });

  it('opens the doc itself, not a thread called "held"', async () => {
    server.on(`/workspaces/${WS}/review-items`, { items: [HELD_ROW] });
    const location = await bootHome();
    await vi.waitFor(() => expect(heldRow()).not.toBeNull());
    heldRow()?.click();
    await vi.waitFor(() => expect(location.navigations.length).toBeGreaterThan(0));
    expect(location.navigations.at(-1)).toBe(`/workspaces/${WS}/docs/${DOC}`);
  });
});
