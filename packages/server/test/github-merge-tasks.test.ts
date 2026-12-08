/**
 * `github-merge-tasks.ts` driven directly: which pushed lines name a merged
 * pull request, which links point at it, and what happens to each linked
 * task by status and done-when state. The route test
 * (`github-hub-routes.test.ts`, section C) covers the signed push end to end.
 *
 * All fixtures synthetic.
 */
import { describe, expect, it } from 'bun:test';
import type { DoneWhenLine } from '@claude-workspaces/core/done-when';
import type { Task, TaskStatus } from '@claude-workspaces/core/task-wire';
import {
  type MergeTaskStore,
  linksPr,
  mergedPrOf,
  moveTasksForMergedPr,
} from '../src/github-merge-tasks.ts';

const REPO = 'riverbend/site';
const LINE = '🔀 PR #7 merged on `riverbend/site`: **Saltmarsh search**';
const PR = { repo: REPO, number: 7, url: 'https://github.com/riverbend/site/pull/7' };

describe('mergedPrOf', () => {
  it('reads the number and repo from the opening of a merge line', () => {
    expect(mergedPrOf({ repo: REPO, kind: 'merge', text: `${LINE}\n${PR.url}` })).toEqual(PR);
  });

  it('reads nothing from a close, another kind, another repo, or a title that imitates a merge', () => {
    const closed = '🚫 PR #7 closed on `riverbend/site`: **Saltmarsh search**';
    expect(mergedPrOf({ repo: REPO, kind: 'merge', text: closed })).toBeNull();
    expect(mergedPrOf({ repo: REPO, kind: 'ci', text: LINE })).toBeNull();
    expect(mergedPrOf({ repo: 'riverbend/other', kind: 'merge', text: LINE })).toBeNull();
    const imitation =
      '🚫 PR #8 closed on `riverbend/site`: **🔀 PR #7 merged on `riverbend/site`:**';
    expect(mergedPrOf({ repo: REPO, kind: 'merge', text: imitation })).toBeNull();
  });
});

describe('linksPr', () => {
  it('matches the pull request, its subpages and any case of the repo', () => {
    expect(linksPr(PR.url, PR)).toBe(true);
    expect(linksPr(`${PR.url}/files?w=1#diff`, PR)).toBe(true);
    expect(linksPr('https://github.com/Riverbend/Site/pull/7', PR)).toBe(true);
    expect(linksPr('http://www.github.com/riverbend/site/pull/7', PR)).toBe(true);
  });

  it('refuses another number, another repo, another host, another scheme and a non-url', () => {
    expect(linksPr('https://github.com/riverbend/site/pull/70', PR)).toBe(false);
    expect(linksPr('https://github.com/riverbend/other/pull/7', PR)).toBe(false);
    expect(linksPr('https://example.com/riverbend/site/pull/7', PR)).toBe(false);
    expect(linksPr('ftp://github.com/riverbend/site/pull/7', PR)).toBe(false);
    expect(linksPr('https://gist.github.com/riverbend/site/pull/7', PR)).toBe(false);
    expect(linksPr('not a url', PR)).toBe(false);
  });
});

function task(id: string, status: TaskStatus, url: string, doneWhen?: DoneWhenLine[]): Task {
  return {
    id,
    workspaceId: 'ws-1',
    title: 'A task',
    assignee: 'Harborlight',
    goal: 'g-1',
    order: 1,
    status,
    after: [],
    links: [{ kind: 'url', url }],
    transitions: [],
    createdAt: 1,
    updatedAt: 1,
    ...(doneWhen ? { doneWhen } : {}),
  } as Task;
}

function fakeStore(tasks: Task[], transitionOk = true) {
  const moves: string[] = [];
  const notes: Array<{ taskId: string; text: string }> = [];
  const store: MergeTaskStore = {
    listTasks: () => tasks,
    transition: (taskId, to) => {
      if (!transitionOk) return { ok: false, error: 'blocked', message: 'Held by another task.' };
      moves.push(`${taskId}->${to}`);
      return { ok: true };
    },
    appendNote: (taskId, input) => {
      notes.push({ taskId, text: input.text });
      return undefined;
    },
  };
  return { store, moves, notes };
}

describe('moveTasksForMergedPr', () => {
  it('moves an in-progress task with no open line, notes an open line, and leaves the rest', () => {
    const tasks = [
      task('t-plain', 'in-progress', PR.url),
      task('t-met', 'in-progress', PR.url, [{ id: 'd-0', text: 'Ships', verdict: 'met' }]),
      task('t-open', 'in-progress', PR.url, [{ id: 'd-0', text: 'Search works' }]),
      task('t-todo', 'todo', PR.url),
      task('t-done', 'done', PR.url),
      task('t-other', 'in-progress', 'https://github.com/riverbend/site/pull/8'),
    ];
    const { store, moves, notes } = fakeStore(tasks);
    const out = moveTasksForMergedPr(store, 'ws-1', PR, () => 5);
    expect(out).toEqual([
      { taskId: 't-plain', outcome: 'done' },
      { taskId: 't-met', outcome: 'done' },
      { taskId: 't-open', outcome: 'noted' },
      { taskId: 't-todo', outcome: 'noted' },
      { taskId: 't-done', outcome: 'already-done' },
    ]);
    expect(moves).toEqual(['t-plain->done', 't-met->done']);
    expect(notes.find((n) => n.taskId === 't-open')?.text).toBe(
      `PR #7 merged: ${PR.url}. Not moved to done: "Search works" is not met yet.`,
    );
    expect(notes.find((n) => n.taskId === 't-todo')?.text).toContain('Left at todo');
    expect(notes.some((n) => n.taskId === 't-other' || n.taskId === 't-done')).toBe(false);
  });

  it('closes a task linking two pull requests on the second merge, not the first', () => {
    const second = 'https://github.com/riverbend/site/pull/9';
    const t = task('t-two', 'in-progress', PR.url);
    t.links.push({ kind: 'url', url: second });
    const { store, moves, notes } = fakeStore([t]);
    store.appendNote = (taskId, input) => {
      notes.push({ taskId, text: input.text });
      t.notes = [
        ...(t.notes ?? []),
        { kind: 'status', text: input.text, agent: input.agent, ts: 1 },
      ] as Task['notes'];
      return undefined;
    };
    expect(moveTasksForMergedPr(store, 'ws-1', PR)).toEqual([
      { taskId: 't-two', outcome: 'noted' },
    ]);
    expect(notes[0]?.text).toContain(`also links ${second}, not merged yet`);
    expect(moves).toEqual([]);
    const pr9 = { repo: REPO, number: 9, url: second };
    expect(moveTasksForMergedPr(store, 'ws-1', pr9)).toEqual([
      { taskId: 't-two', outcome: 'done' },
    ]);
    expect(moves).toEqual(['t-two->done']);
  });

  it('notes a refused transition instead of claiming the move', () => {
    const { store, moves, notes } = fakeStore([task('t-1', 'in-progress', PR.url)], false);
    expect(moveTasksForMergedPr(store, 'ws-1', PR)).toEqual([{ taskId: 't-1', outcome: 'noted' }]);
    expect(moves).toEqual([]);
    expect(notes[0]?.text).toBe(
      `PR #7 merged: ${PR.url}. Not moved to done: Held by another task.`,
    );
  });
});
