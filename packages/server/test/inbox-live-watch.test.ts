/**
 * Incoming Messages tells the workspaces list's feed about every write, and
 * about a snooze ending or a line moving when nobody writes
 * (`inbox/live.ts`). The clock and the timer are injected; the store is the real one over a temp dir.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { layoutInbox } from '../src/inbox/layout.ts';
import { watchInbox } from '../src/inbox/live.ts';
import { InboxStore } from '../src/inbox/store.ts';
import type { InboxRowInput } from '../src/inbox/types.ts';
import { validateRow } from '../src/inbox/validate.ts';
import { CONFIG, NOW, row } from './inbox-fixtures.ts';

/** The first Pacific midnight after NOW (2 October 2026, 08:00 there). */
const MIDNIGHT = Date.UTC(2026, 9, 3, 7, 0, 0);

let dir: string;
let now: number;
let store: InboxStore;
let timers: Array<{ fn: () => void; at: number; live: boolean }>;
let notified: number;
let stop: () => void;

const schedule = (fn: () => void, ms: number) => {
  const t = {
    fn: () => {
      t.live = false;
      fn();
    },
    at: now + ms,
    live: true,
  };
  timers.push(t);
  return () => {
    t.live = false;
  };
};
const pending = () => timers.filter((t) => t.live);
const input = (over: Record<string, unknown> = {}): InboxRowInput => {
  const v = validateRow(row(over), { config: CONFIG, now, goalIsLive: () => false });
  if (!v.ok) throw new Error(v.reason);
  return v.row;
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'inbox-live-'));
  now = NOW;
  store = new InboxStore(dir, () => now);
  timers = [];
  notified = 0;
  stop = watchInbox({ store, notify: () => (notified += 1), now: () => now, schedule });
});

afterEach(() => {
  stop();
  rmSync(dir, { recursive: true, force: true });
});

describe('watchInbox', () => {
  it('tells the feed about a post and a tap', () => {
    store.post([input()], 'p-1');
    expect(notified).toBeGreaterThan(0);
    const before = notified;
    const id = store.list()[0]?.id ?? '';
    expect(store.act(id, { kind: 'remove' }).ok).toBe(true);
    expect(notified).toBeGreaterThan(before);
  });

  it('re-reads the store when a snooze ends, so the row comes back on its own', () => {
    store.post([input()], 'p-1');
    const id = store.list()[0]?.id ?? '';
    const until = now + 3_600_000;
    expect(store.act(id, { kind: 'snooze', until }).ok).toBe(true);
    const timer = pending().at(-1);
    expect(timer?.at).toBe(until);
    const before = notified;
    now = until;
    timer?.fn();
    expect(store.get(id)?.state).toBe('open');
    expect(notified).toBeGreaterThan(before);
    // The row is back with a due day, so the next thing to wait for is midnight.
    expect(pending().map((t) => t.at)).toEqual([MIDNIGHT]);
  });

  it('tells the feed at Pacific midnight, when due days come nearer and nothing is written', () => {
    store.post([input({ replyBy: 'tomorrow' })], 'p-1');
    const rows = JSON.stringify(store.list());
    expect(pending().map((t) => t.at)).toEqual([MIDNIGHT]);
    const before = notified;
    now = MIDNIGHT;
    pending()[0]?.fn();
    expect(notified).toBe(before + 1);
    expect(JSON.stringify(store.list())).toBe(rows);
    expect(pending().map((t) => t.at)).toEqual([MIDNIGHT + 86_400_000]);
  });

  it('tells the feed when an undated line turns a week old and folds', () => {
    const receivedAt = NOW - 3_600_000;
    store.post([input({ replyBy: 'when-free', receivedAt })], 'p-1');
    const foldsAt = receivedAt + 7 * 86_400_000;
    expect(pending().map((t) => t.at)).toEqual([foldsAt]);
    const before = notified;
    now = foldsAt;
    pending()[0]?.fn();
    expect(notified).toBe(before + 1);
    expect(store.list()[0]?.state).toBe('open');
    expect(pending()).toHaveLength(0);
  });

  it('tells the feed when a line brought back by its snooze folds again on day eight', () => {
    store.post([input({ askKind: 'fyi', replyBy: 'when-free' })], 'p-1');
    const id = store.list()[0]?.id ?? '';
    store.act(id, { kind: 'snooze', until: now + 3_600_000 });
    now += 3_600_000;
    pending()[0]?.fn();
    const folded = () =>
      layoutInbox({
        rows: store.list(),
        lastPassAt: undefined,
        now,
        projectRank: () => undefined,
        goalIndex: () => undefined,
      }).later.length;
    expect(folded()).toBe(0);
    for (let day = 0; day < 8; day++) {
      expect(folded()).toBe(0);
      expect(pending().map((t) => t.at)).toEqual([MIDNIGHT + day * 86_400_000]);
      now = MIDNIGHT + day * 86_400_000;
      const before = notified;
      pending()[0]?.fn();
      expect(notified).toBe(before + 1);
    }
    expect(folded()).toBe(1);
    expect(pending()).toHaveLength(0);
  });

  it('does not tell the feed when a timer fires before its instant', () => {
    store.post([input({ replyBy: 'tomorrow' })], 'p-1');
    const before = notified;
    now = NOW + 60_000;
    pending()[0]?.fn();
    expect(notified).toBe(before);
    expect(pending().map((t) => t.at)).toEqual([MIDNIGHT]);
  });

  it('stops listening once unwired', () => {
    stop();
    store.post([input()], 'p-1');
    expect(notified).toBe(0);
  });
});
