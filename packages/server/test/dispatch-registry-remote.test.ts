/**
 * The dispatch registry holding a builder on another machine: one registered
 * with no worktree, because its folder is not on this disk. The watcher and
 * the git read are recorders, so a folder the registry touched would show.
 * The route a lead registers one through is `seat-lead-dispatch.test.ts`.
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DispatchRegistry, type WatchFactory, hasOpenBuilder } from '../src/dispatch-registry.ts';

const tempDir = () => mkdtempSync(join(tmpdir(), 'dispatch-remote-'));

/** A watch factory the test drives by hand. */
function fakeWatch() {
  const handles = new Map<string, { fail: (err: unknown) => void }>();
  const factory: WatchFactory = (path, _onEvent, onError) => {
    handles.set(path, { fail: onError });
    return { close: () => {} };
  };
  return { factory, handles };
}

describe('a builder on another machine, registered with no worktree', () => {
  const remote = (over: { isTaskOver?: (id: string) => boolean } = {}) => {
    const dataDir = tempDir();
    const asked: string[] = [];
    const { factory, handles } = fakeWatch();
    const clock = { now: 1_000 };
    const make = () =>
      new DispatchRegistry({
        dataDir,
        watchFactory: factory,
        now: () => clock.now,
        headCommitOf: (path) => {
          asked.push(path);
          return null;
        },
        ...over,
      });
    return { dataDir, asked, handles, clock, make };
  };

  it('is held without a watch or a git read, and survives a restart', () => {
    const { dataDir, asked, handles, clock, make } = remote();
    const reg = make();
    try {
      expect(reg.register('t-alpha', undefined, 'Bob').ok).toBe(true);
      clock.now = 90_000_000;
      const [held] = reg.list();
      expect(held).toEqual({
        taskId: 't-alpha',
        agentName: 'Bob',
        registeredAt: 1_000,
        watching: false,
      });
      expect(held && hasOpenBuilder(held)).toBe(true);
      // Its registration is all that is seen of it, however late it is asked.
      expect(reg.activityFor('t-alpha')).toBe(1_000);
      const revived = make();
      expect(revived.list()).toEqual(held ? [held] : []);
      expect(revived.activityFor('t-alpha')).toBe(1_000);
      revived.stop();
      expect(asked).toEqual([]);
      expect(handles.size).toBe(0);
    } finally {
      reg.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('ends when its task is over, or when it is closed', () => {
    const over = new Set<string>();
    const { dataDir, make } = remote({ isTaskOver: (id) => over.has(id) });
    const reg = make();
    try {
      reg.register('t-alpha', undefined);
      reg.register('t-beta', undefined);
      over.add('t-alpha');
      expect(reg.list().map((d) => d.taskId)).toEqual(['t-beta']);
      expect(reg.close('t-beta')).toMatchObject({ closed: true });
      expect(reg.list()).toEqual([]);
    } finally {
      reg.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('is not what a stored record with a bad path is read as', () => {
    const { dataDir, make } = remote();
    writeFileSync(
      join(dataDir, 'dispatches.json'),
      JSON.stringify({
        version: 1,
        dispatches: {
          't-number': { worktreePath: 7, registeredAt: 1 },
          't-empty': {},
          't-good': { registeredAt: 5 },
        },
      }),
    );
    const reg = make();
    try {
      expect(reg.list().map((d) => d.taskId)).toEqual(['t-good']);
    } finally {
      reg.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('is told apart from a worktree whose watcher failed', () => {
    const { dataDir, handles, make } = remote();
    const worktree = tempDir();
    const reg = make();
    try {
      reg.register('t-alpha', worktree);
      expect(reg.list().map(hasOpenBuilder)).toEqual([true]);
      handles.get(worktree)?.fail(new Error('watch ended (test)'));
      expect(reg.list().map(hasOpenBuilder)).toEqual([false]);
    } finally {
      reg.stop();
      for (const d of [dataDir, worktree]) rmSync(d, { recursive: true, force: true });
    }
  });
});
