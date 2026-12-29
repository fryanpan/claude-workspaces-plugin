/**
 * What the Related Links add box does with each kind of address, and what it
 * says when the write is refused.
 *
 * The control takes any URL and the WRITE it makes depends on what the URL
 * names, so the interesting assertions are the request that went out and the
 * sentence that came back. Three of the four cases here are refusals, which is
 * where this control was weakest: a goal link could never succeed and reported
 * itself as a failed ticket-block, a signed-out session read as a bad link,
 * and a refused cycle arrived with the ring named and threw the name away
 * (found in review, 2026-09-03).
 *
 * Fixtures are synthetic.
 */
import { parseWorkspaceLink } from '@claude-workspaces/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type BoardActionDeps,
  CURRENT_WAIT_MS,
  createBoardActions,
} from '../src/board/board-actions.ts';
import type { BoardTask } from '../src/board/board-model.ts';

const NOW = 1_700_000_000_000;
const WS = 'w-test';

function task(over: Partial<BoardTask> = {}): BoardTask {
  return {
    id: 't-me',
    title: 'Wire the task panel',
    status: 'todo',
    assignee: 'agent',
    goal: 'g-board',
    order: 1,
    after: [],
    links: [],
    transitions: [],
    bodyDocId: 'task:t-me',
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  } as BoardTask;
}

type Sent = { path: string; body: Record<string, unknown> };
let sent: Sent[];
let reply: { status: number; body: Record<string, unknown> };

function actions(over: Partial<BoardActionDeps> = {}) {
  const deps = {
    workspaceId: WS,
    author: { id: 'u-1', name: 'Wren', kind: 'known', color: '#68a' },
    state: {} as BoardActionDeps['state'],
    renderAll: vi.fn(),
    renderDetail: vi.fn(),
    renderLead: vi.fn(),
    focusTitle: vi.fn(),
    location: { assign: vi.fn() },
    ...over,
  } as BoardActionDeps;
  return createBoardActions(deps);
}

const toastText = () => document.getElementById('board-toast')?.textContent ?? '';

beforeEach(() => {
  history.replaceState(null, '', `/workspaces/${WS}/tasks/t-me`);
  sent = [];
  reply = { status: 200, body: { ok: true } };
  const toast = document.createElement('div');
  toast.id = 'board-toast';
  document.body.replaceChildren(toast);
  vi.stubGlobal('fetch', (path: string, init: { body?: string }) => {
    sent.push({ path, body: JSON.parse(init?.body ?? '{}') as Record<string, unknown> });
    return Promise.resolve({
      ok: reply.status >= 200 && reply.status < 300,
      status: reply.status,
      json: () => Promise.resolve(reply.body),
    } as Response);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe('what the add box writes', () => {
  it('makes a ticket link into a blocking edge', async () => {
    await actions().addRelatedLink(task(), `/workspaces/${WS}?task=t-gate`);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.path).toBe(`/workspaces/${WS}/tasks/t-me/park`);
    expect(sent[0]?.body.blockedBy).toEqual(['t-gate']);
  });

  it('keeps a GOAL link as a plain address — a ticket waits on tickets', async () => {
    await actions().addRelatedLink(task(), `/workspaces/${WS}?goal=g-board`);
    expect(sent).toHaveLength(1);
    // It used to go to /park with a goal id, which the store refuses because
    // goal rows are not in its task map: the paste could only ever fail, and
    // the reader was told the ticket-block had failed.
    expect(sent[0]?.path).toBe(`/workspaces/${WS}/tasks/t-me/links`);
    expect(sent[0]?.body.ref).toEqual({ kind: 'url', url: `/workspaces/${WS}?goal=g-board` });
    expect(toastText()).toBe('');
    // Control: this address IS recognised as a goal on this workspace, so the
    // plain-address arm above is a decision and not a parse that failed.
    expect(parseWorkspaceLink(`/workspaces/${WS}?goal=g-board`)).toEqual({
      kind: 'goal',
      workspaceId: WS,
      goalId: 'g-board',
    });
  });

  it('refuses a self-link before it reaches the server', async () => {
    await actions().addRelatedLink(task(), `/workspaces/${WS}?task=t-me`);
    expect(sent).toHaveLength(0);
    expect(toastText()).toContain('cannot wait on itself');
  });
});

describe("a write that sends a whole value back, pressed on the device's old copy", () => {
  /** The board's rows turn current when the case says so. */
  function held() {
    const waiting: (() => void)[] = [];
    const state = {
      tasks: new Map([['t-me', task({ after: ['t-a', 't-b'] })]]),
      info: { goals: [{ id: 'g-board', title: 'Open the old pier' }] },
    };
    return {
      state,
      verbs: actions({
        state: state as unknown as BoardActionDeps['state'],
        whenCurrent: (cb) => waiting.push(cb),
      }),
      arrive: () => {
        for (const cb of waiting.splice(0)) cb();
      },
    };
  }

  it('takes one blocker off the list as it is now, not as it was', async () => {
    const { state, verbs, arrive } = held();
    const old = task({ after: ['t-a', 't-b'] });
    const pressed = verbs.removeRelatedLink(old, {
      kind: 'blocker',
      taskId: 't-a',
    } as Parameters<typeof verbs.removeRelatedLink>[1]);
    await Promise.resolve();
    expect(sent).toHaveLength(0);
    state.tasks.set('t-me', task({ after: ['t-a', 't-b', 't-c'] }));
    arrive();
    await pressed;
    expect(sent.map((s) => s.body.after)).toEqual([['t-b', 't-c']]);
  });

  it('takes two blockers off when both were pressed before the rows came', async () => {
    const { state, verbs, arrive } = held();
    const old = task({ after: ['t-a', 't-b'] });
    const press = (taskId: string) =>
      verbs.removeRelatedLink(old, { kind: 'blocker', taskId } as Parameters<
        typeof verbs.removeRelatedLink
      >[1]);
    const both = [press('t-a'), press('t-b')];
    state.tasks.set('t-me', task({ after: ['t-a', 't-b', 't-c'] }));
    arrive();
    await Promise.all(both);
    // The route replaces the list, so the last one is what stays.
    expect(sent.at(-1)?.body.after).toEqual(['t-c']);
  });

  it('says it failed, and sends nothing, when the current rows never come', async () => {
    vi.useFakeTimers();
    try {
      const { verbs, arrive } = held();
      const pressed = verbs.setGoalDue('g-board', 'Open the old pier', NOW);
      await vi.advanceTimersByTimeAsync(CURRENT_WAIT_MS);
      await pressed;
      arrive();
      expect(sent).toHaveLength(0);
      expect(toastText()).toBe('Setting the due date failed');
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a goal's new name when its due date is set", async () => {
    const { state, verbs, arrive } = held();
    const pressed = verbs.setGoalDue('g-board', 'Open the old pier', NOW);
    await Promise.resolve();
    expect(sent).toHaveLength(0);
    state.info.goals = [{ id: 'g-board', title: 'Open the Saltmarsh pier' }];
    arrive();
    await pressed;
    expect(sent[0]?.body).toMatchObject({ title: 'Open the Saltmarsh pier', dueAt: NOW });
  });
});

describe('what it says when the write is refused', () => {
  it('names the ring a cycle refusal came back with', async () => {
    reply = {
      status: 400,
      body: {
        ok: false,
        error: 'cycle',
        message: "that edge would close a loop: 'A' waiting on 'B' waiting on 'A'",
      },
    };
    await actions().addRelatedLink(task(), `/workspaces/${WS}?task=t-gate`);
    expect(toastText()).toContain("'A' waiting on 'B'");
  });

  it('says the SESSION is the problem on a 401, not the link', async () => {
    reply = { status: 401, body: { error: 'sign_in_required', signInUrl: '/signin' } };
    await actions().addRelatedLink(task(), `/workspaces/${WS}?task=t-gate`);
    expect(toastText()).toContain('Sign in');
    // Positive control: the same route failing for a reason the server does
    // not explain still falls back to the plain report.
    reply = { status: 500, body: {} };
    await actions().addRelatedLink(task(), `/workspaces/${WS}?task=t-gate`);
    expect(toastText()).toBe('Adding the blocking ticket failed');
  });

  it('keeps the 400 reading for an address the server will not store', async () => {
    reply = { status: 400, body: { error: 'bad scheme' } };
    await actions().addRelatedLink(task(), 'javascript:alert(1)');
    expect(toastText()).toBe('That is not a link we can store');
  });
});
