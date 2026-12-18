/**
 * The inbox reader's own order (`inbox/reader-order.ts`): where it puts the
 * rows it names, where the due rule puts the rest, what makes one place or
 * the whole order lapse, and that Home, the read-back and the live timer
 * agree on it. Who may send one is `inbox-posters.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inboxSectionFor } from '../src/inbox/landing.ts';
import { layoutInbox } from '../src/inbox/layout.ts';
import { watchInbox } from '../src/inbox/live.ts';
import { inboxReadback } from '../src/inbox/readback.ts';
import { orderLapsesAt } from '../src/inbox/reader-order.ts';
import { InboxStore } from '../src/inbox/store.ts';
import type { InboxRow, InboxRowInput } from '../src/inbox/types.ts';
import { validateRow } from '../src/inbox/validate.ts';
import { TaskStore } from '../src/tasks.ts';
import { CONFIG, NOW, row, stored } from './inbox-fixtures.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

describe('the list around the reader’s order', () => {
  const layout = (rows: InboxRow[], named: InboxRow[], now = NOW) => {
    const out = layoutInbox({
      rows,
      lastPassAt: NOW,
      now,
      projectRank: () => undefined,
      goalIndex: () => undefined,
      order: { at: NOW, keys: named.map((r) => r.dedupeKey) },
    });
    const ids = (list: readonly InboxRow[]) => list.map((r) => r.id);
    return { main: ids(out.main), later: ids(out.later), placed: [...out.placed] };
  };
  const today = () => stored({ replyBy: 'today', judgedAt: NOW });
  const week = () => stored({ replyBy: 'this-week', judgedAt: NOW });

  it('shows the named rows in the order given, against the due rule', () => {
    const [a, b, c] = [today(), week(), week()];
    expect(layout([a, b, c], [c, b, a]).main).toEqual([c.id, b.id, a.id]);
    // CONTROL: with no order the due rule puts today's first.
    expect(layout([a, b, c], []).main[0]).toBe(a.id);
  });

  it('puts an unnamed row due today above the first named row that is not', () => {
    const [first, second, third] = [today(), week(), today()];
    const urgent = today();
    const overdue = stored({ replyBy: 'today', judgedAt: NOW - 3 * DAY });
    const main = layout([first, second, third, urgent, overdue], [first, second, third]).main;
    expect(main[0]).toBe(first.id);
    expect(main.slice(1, 3).sort()).toEqual([urgent.id, overdue.id].sort());
    expect(main.slice(3)).toEqual([second.id, third.id]);
  });

  it('puts any other unnamed row after the named ones', () => {
    const [named, tomorrow, longOverdue] = [
      stored({ replyBy: 'when-free' }),
      stored({ replyBy: 'tomorrow', judgedAt: NOW }),
      stored({ replyBy: 'today', judgedAt: NOW - 9 * DAY }),
    ];
    expect(layout([longOverdue, tomorrow, named], [named]).main).toEqual([
      named.id,
      tomorrow.id,
      longOverdue.id,
    ]);
  });

  it('puts an unnamed row due today after the named ones when all of those are due today', () => {
    const [a, b, urgent, other] = [today(), today(), today(), week()];
    expect(layout([other, urgent, a, b], [b, a]).main).toEqual([b.id, a.id, urgent.id, other.id]);
  });

  it('never folds a named row, and still folds an unnamed one', () => {
    const fyi = stored({ askKind: 'fyi' });
    const old = stored({ replyBy: 'when-free', receivedAt: NOW - 9 * DAY });
    const other = stored({ askKind: 'fyi' });
    expect(layout([fyi, old, other], [old, fyi])).toEqual({
      main: [old.id, fyi.id],
      later: [other.id],
      placed: [old.id, fyi.id],
    });
  });

  it('keeps a row back from its snooze above the order, named or not', () => {
    const back = (): InboxRow =>
      stored({
        askKind: 'fyi',
        history: [
          { at: NOW - DAY, from: 'open', to: 'snoozed', by: 'owner', snoozedUntil: NOW - HOUR },
          { at: NOW - HOUR, from: 'snoozed', to: 'open', by: 'owner', why: 'snooze-ended' },
        ],
      });
    const [named, unnamed, top] = [back(), back(), today()];
    const out = layout([top, named, unnamed], [top, named]);
    expect(out.main.slice(0, 2).sort()).toEqual([named.id, unnamed.id].sort());
    expect(out.main[2]).toBe(top.id);
    expect(out.placed).toEqual([top.id]);
  });

  it('lapses as a whole 36 hours after it was given', () => {
    const [a, b] = [stored({ askKind: 'fyi' }), week()];
    expect(layout([a, b], [a, b], NOW + 36 * HOUR - 1).main).toEqual([a.id, b.id]);
    expect(layout([a, b], [a, b], NOW + 36 * HOUR)).toEqual({
      main: [b.id],
      later: [a.id],
      placed: [],
    });
    expect(orderLapsesAt({ at: NOW, keys: ['gmail:a'] }, NOW)).toBe(NOW + 36 * HOUR);
    expect(orderLapsesAt({ at: NOW, keys: [] }, NOW)).toBeUndefined();
  });
});

describe('the stored order', () => {
  let dir: string;
  let now: number;
  let store: InboxStore;
  const input = (over: Record<string, unknown> = {}): InboxRowInput => {
    const v = validateRow(row(over), { config: CONFIG, now, goalIsLive: () => true });
    if (!v.ok) throw new Error(v.reason);
    return v.row;
  };
  const idOf = (key: string) => store.list().find((r) => r.dedupeKey === key)?.id ?? '';
  const keys = () => store.order()?.keys;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'inbox-order-'));
    now = NOW;
    store = new InboxStore(dir, () => now);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('keeps open rows only, counts the rest, and survives a restart', () => {
    const [a, b, gone] = [input(), input(), input()];
    store.post([a, b, gone], 'p1');
    store.act(idOf(gone.dedupeKey), { kind: 'remove' });
    now += HOUR;
    const given = [b.dedupeKey, 'gmail:nowhere', gone.dedupeKey, a.dedupeKey, b.dedupeKey, 7];
    expect(store.setOrder(given)).toEqual({ placed: 2, ignored: 4 });
    const kept = { at: NOW + HOUR, keys: [b.dedupeKey, a.dedupeKey] };
    expect(store.order()).toEqual(kept);
    expect(new InboxStore(dir, () => now).order()).toEqual(kept);
    store.setOrder([a.dedupeKey]);
    expect(keys()).toEqual([a.dedupeKey]);
  });

  it('lets go of a row whose message, reply-by or date changed, and of no other', () => {
    const rows = [input(), input(), input(), input({ stated: '2026-10-09' }), input()];
    const [message, replyBy, stated, undated, same] = rows as [
      InboxRowInput,
      InboxRowInput,
      InboxRowInput,
      InboxRowInput,
      InboxRowInput,
    ];
    store.post(rows, 'p1');
    const all = rows.map((r) => r.dedupeKey);
    const lapsedBy = (changed: InboxRowInput) => {
      store.setOrder(all);
      store.post([changed], 'p2');
      return all.filter((k) => !keys()?.includes(k));
    };
    expect(lapsedBy({ ...same, purpose: 'Asks again about Saltmarsh' })).toEqual([]);
    expect(lapsedBy({ ...message, messageCount: 2 })).toEqual([message.dedupeKey]);
    expect(lapsedBy({ ...replyBy, replyBy: 'today' })).toEqual([replyBy.dedupeKey]);
    expect(lapsedBy({ ...stated, stated: '2026-10-08' })).toEqual([stated.dedupeKey]);
    const { stated: _, ...noDate } = undated;
    expect(lapsedBy(noDate)).toEqual([undated.dedupeKey]);
  });

  it('is what Home draws and what the read-back reports', () => {
    const taskStore = new TaskStore({ dataDir: dir });
    try {
      const rows = [
        input({ purpose: 'Due today', replyBy: 'today' }),
        input({ purpose: 'Named fyi', askKind: 'fyi' }),
        input({ purpose: 'Named second' }),
        input({ purpose: 'Left out', replyBy: 'this-week' }),
      ];
      store.post(rows, 'p1');
      store.setOrder([rows[1]?.dedupeKey, rows[2]?.dedupeKey]);
      const { open } = inboxReadback({
        store,
        taskStore,
        projects: [],
        isPrivate: () => false,
        now,
      });
      expect(open.map((r) => [r.purpose, r.place, r.placedByReader])).toEqual([
        ['Due today', 'top', false],
        ['Named fyi', 'top', true],
        ['Named second', 'top', true],
        ['Left out', 'top', false],
      ]);
      const html = inboxSectionFor({ store, taskStore, rankOf: new Map(), config: CONFIG, now });
      const drawn = [...html.matchAll(/data-row="([^"]+)"/g)].map((m) => m[1] ?? '');
      expect(drawn).toEqual(open.map((r) => idOf(r.dedupeKey)));
      expect(html).not.toContain('data-fold="later"');
    } finally {
      taskStore.stop();
    }
  });

  it('tells open pages when it is given and when it lapses', () => {
    // An undated fyi line: nothing but the order can move it.
    const fyi = input({ askKind: 'fyi', replyBy: 'when-free' });
    store.post([fyi], 'p1');
    let notified = 0;
    let timer: { fn: () => void; at: number } | undefined;
    const stop = watchInbox({
      store,
      notify: () => {
        notified += 1;
      },
      now: () => now,
      schedule: (fn, ms) => {
        const mine = { fn, at: now + ms };
        timer = mine;
        return () => {
          if (timer === mine) timer = undefined;
        };
      },
    });
    expect(timer).toBeUndefined();
    store.setOrder([fyi.dedupeKey]);
    expect(notified).toBe(1);
    const armed = timer as { fn: () => void; at: number } | undefined;
    expect(armed?.at).toBe(NOW + 36 * HOUR);
    now = NOW + 36 * HOUR;
    timer = undefined;
    armed?.fn();
    expect(notified).toBe(2);
    expect(timer).toBeUndefined();
    stop();
  });
});
