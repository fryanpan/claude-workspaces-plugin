/**
 * A link opened while the board is still drawn from this device's copy: what
 * the server already answered opens at once, and what depends on the board's
 * rows waits for them, without being called gone.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WALK_HANDOFF_DEADLINE_MS } from '../src/board/board-deep-links.ts';
import {
  GOALS,
  NOW,
  OLD,
  WS,
  answerAlice,
  board,
  copyOf,
  memoryStore,
  open,
  row,
  server,
  stateOf,
} from './board-device-copy-harness.ts';
import { settle } from './boot-harness.ts';

const THREAD = {
  kind: 'doc-thread',
  docId: 'd-1',
  threadId: 'th-1',
  title: 'The tide table',
  ask: 'Spring or neap?',
  askedBy: 'Bob',
  since: NOW,
  band: 'declared',
};
const HOME = `https://board.test/workspaces/${WS}/home`;
const hidden = (id: string) => document.getElementById(id)?.classList.contains('hidden');

beforeEach(() => answerAlice());
afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = '';
});

describe('a link opened on the copy', () => {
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
      items: [THREAD],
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

  it("keeps a goal's panel open when the goal is newer than the copy", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const goals = [...GOALS, { id: 'g-2', title: 'Hang the Riverbend sign' }];
    answerAlice(goals);
    const { sockets } = await open(memoryStore(copyOf(OLD())).store, {
      url: `https://board.test/workspaces/${WS}/tasks?goal=g-2`,
      turn: () => vi.advanceTimersByTimeAsync(10),
    });
    const panel = () => document.getElementById('board-goal-detail')?.textContent ?? '';
    // Control: the page is on the copy.
    expect(document.getElementById('board')?.textContent).toContain('Survey the pilings');
    expect(hidden('board-goal-detail')).toBe(false);
    expect(panel()).toContain('Hang the Riverbend sign');
    await vi.advanceTimersByTimeAsync(WALK_HANDOFF_DEADLINE_MS + 1);
    expect(hidden('board-goal-detail')).toBe(false);
    sockets.first().syncWith(stateOf(board([row('t-1', 'Survey the pilings')], goals)));
    await vi.advanceTimersByTimeAsync(10);
    expect(panel()).toContain('Hang the Riverbend sign');
    expect(hidden('board-toast')).toBe(true);
  });
});

describe('"Review all" opened on the copy', () => {
  const walkOnCopy = async () => {
    server.on(`/workspaces/${WS}/review-items`, { items: [THREAD] });
    return open(memoryStore(copyOf(OLD())).store, { url: `${HOME}?walk=1` });
  };

  it("starts once the server's rows are in, and not before", async () => {
    const { sockets } = await walkOnCopy();
    expect(hidden('board-walkthrough')).toBe(true);
    sockets.first().syncWith(stateOf(OLD()));
    await settle();
    expect(hidden('board-walkthrough')).toBe(false);
  });

  it.each([
    ['left Home', 'tasks'],
    ['opened a task there', 'home?task=t-1'],
  ])('does not start over a reader who %s meanwhile', async (_, to) => {
    const page = await walkOnCopy();
    page.location.moveTo(`/workspaces/${WS}/${to}`);
    page.window.dispatchEvent(new Event('popstate'));
    page.sockets.first().syncWith(stateOf(OLD()));
    await settle();
    expect(hidden('board-walkthrough')).toBe(true);
    expect(page.location.navigations).toEqual([]);
  });
});
