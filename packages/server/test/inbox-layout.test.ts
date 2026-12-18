/**
 * Which rows Incoming Messages lists, in what order, and which fold under
 * "later" (`inbox/layout.ts`) — read at different times over the same rows,
 * because nothing about the fold or the order is stored.
 */
import { describe, expect, it } from 'bun:test';
import { layoutInbox, nextLayoutChange } from '../src/inbox/layout.ts';
import type { InboxRow } from '../src/inbox/types.ts';
import { NOW, stored } from './inbox-fixtures.ts';

const DAY = 86_400_000;
const MIDNIGHT = Date.UTC(2026, 9, 3, 7, 0, 0);

const layout = (rows: InboxRow[], now = NOW, lastPassAt: number | undefined = NOW) => {
  const out = layoutInbox({
    rows,
    lastPassAt,
    now,
    projectRank: () => undefined,
    goalIndex: () => undefined,
  });
  return { main: out.main.map((r) => r.id), later: out.later.map((r) => r.id), sent: out.sent };
};

describe('layoutInbox', () => {
  it('moves a "this-week" row above a newer one as the days pass, with no new post', () => {
    const friday = stored({ replyBy: 'this-week', judgedAt: NOW });
    const newer = stored({ replyBy: 'this-week', judgedAt: NOW + DAY, receivedAt: NOW + DAY });
    expect(layout([friday, newer], NOW + DAY).main).toEqual([newer.id, friday.id]);
    expect(layout([friday, newer], NOW + 4 * DAY).main).toEqual([friday.id, newer.id]);
  });

  it('puts a row whose message names today above a later guess', () => {
    const named = stored({ replyBy: 'this-week', stated: '2026-10-02', judgedAt: NOW });
    const guess = stored({ replyBy: 'tomorrow', judgedAt: NOW });
    expect(layout([guess, named]).main).toEqual([named.id, guess.id]);
  });

  it('folds every fyi, even one due today', () => {
    const fyi = stored({ askKind: 'fyi', replyBy: 'today' });
    const ask = stored({});
    expect(layout([fyi, ask])).toMatchObject({ main: [ask.id], later: [fyi.id] });
  });

  it('folds an undated row at a week old, and leaves the row itself untouched', () => {
    const r = stored({ replyBy: 'when-free', receivedAt: NOW });
    const before = JSON.stringify(r);
    expect(layout([r], NOW + 7 * DAY - 1).main).toEqual([r.id]);
    expect(layout([r], NOW + 7 * DAY).later).toEqual([r.id]);
    expect(layout([r], NOW + 400 * DAY).later).toEqual([r.id]);
    expect(JSON.stringify(r)).toBe(before);
  });

  it('never folds a dated row for its age', () => {
    const r = stored({ replyBy: 'today', receivedAt: NOW - 60 * DAY });
    expect(layout([r]).main).toEqual([r.id]);
  });

  it('lists no snoozed, removed or answered row, but keeps a sent one until the next pass', () => {
    const snoozed = stored({ state: 'snoozed', snoozedUntil: NOW + DAY });
    const removed = stored({ state: 'dismissed' });
    const sent = stored({
      state: 'answered',
      history: [{ at: NOW, from: 'open', to: 'answered', by: 'owner-send', channel: 'gmail' }],
    });
    const rows = [snoozed, removed, sent];
    expect(layout(rows, NOW, NOW - 1).main).toEqual([sent.id]);
    expect(layout(rows, NOW, NOW - 1).sent.get(sent.id)).toBe(NOW);
    expect(layout(rows, NOW, NOW + 1)).toMatchObject({ main: [], later: [] });
  });
});

describe('a row whose snooze ended', () => {
  const ended: InboxRow['history'] = [
    { at: NOW - DAY, from: 'open', to: 'snoozed', by: 'owner', snoozedUntil: NOW },
    { at: NOW, from: 'snoozed', to: 'open', by: 'owner', why: 'snooze-ended' },
  ];
  const fyi = stored({ askKind: 'fyi', history: ended });
  const old = stored({ replyBy: 'when-free', receivedAt: NOW - 12 * DAY, history: ended });
  const soon = stored({ replyBy: 'tomorrow', judgedAt: NOW });

  it('is in the first group, an fyi and an old undated one alike', () => {
    const out = layout([soon, fyi, old]);
    expect(out.main).toEqual([fyi.id, old.id, soon.id]);
    expect(out.later).toEqual([]);
  });

  it('leads the list, newest return first, so six rows due today cannot hide it', () => {
    const board = { workspaceId: 'ws-harbor', goalId: 'g-1' };
    const due = Array.from({ length: 6 }, () =>
      stored({ replyBy: 'today', judgedAt: NOW, receivedAt: NOW, goal: board }),
    );
    const earlier = stored({
      history: ended.map((h) => ({ ...h, at: h.at - 3_600_000 })),
      receivedAt: NOW,
      goal: board,
    });
    const { main } = layoutInbox({
      rows: [...due, earlier, old],
      lastPassAt: NOW,
      now: NOW,
      projectRank: () => 1,
      goalIndex: () => 0,
    });
    // `old` has no goal and the oldest message: only its return puts it first.
    expect(main.slice(0, 2).map((r) => r.id)).toEqual([old.id, earlier.id]);
    expect(main).toHaveLength(8);
  });

  it('keeps its place when he answers with Send, and when he undoes a tap', () => {
    const tapped = (entry: InboxRow['history']) =>
      stored({ askKind: 'fyi', history: [...ended, ...entry] });
    const at = NOW + 60_000;
    const sent = {
      ...tapped([{ at, from: 'open', to: 'answered', by: 'owner-send', channel: 'gmail' }]),
      state: 'answered' as const,
    };
    expect(layout([soon, sent], at).main).toEqual([sent.id, soon.id]);
    const undone = tapped([
      { at, from: 'open', to: 'dismissed', by: 'owner' },
      { at: at + 1, from: 'dismissed', to: 'open', by: 'owner', why: 'undo' },
    ]);
    expect(layout([soon, undone], at + 1).main).toEqual([undone.id, soon.id]);
    const broughtBack = tapped([
      { at, from: 'open', to: 'dismissed', by: 'owner' },
      { at: at + 1, from: 'dismissed', to: 'open', by: 'owner' },
    ]);
    expect(layout([soon, broughtBack], at + 1).later).toEqual([broughtBack.id]);
  });

  it('folds again on day eight, and the timer waits for each midnight until then', () => {
    expect(layout([fyi, old], NOW + 7 * DAY).main).toEqual([fyi.id, old.id]);
    expect(nextLayoutChange([fyi, old], NOW)).toBe(MIDNIGHT);
    expect(nextLayoutChange([fyi, old], NOW + 7 * DAY)).toBe(MIDNIGHT + 7 * DAY);
    const day8 = MIDNIGHT + 7 * DAY;
    expect(layout([fyi, old], day8)).toMatchObject({ main: [], later: [old.id, fyi.id] });
    expect(nextLayoutChange([old], day8)).toBeUndefined();
  });
});

describe('nextLayoutChange', () => {
  it('is Pacific midnight while a due row can move, or sooner if a row folds first', () => {
    const dated = stored({ judgedAt: NOW });
    expect(nextLayoutChange([dated], NOW)).toBe(MIDNIGHT);
    const folding = stored({ replyBy: 'when-free', receivedAt: NOW - 7 * DAY + 60_000 });
    expect(nextLayoutChange([dated, folding], NOW)).toBe(NOW + 60_000);
  });

  it('is nothing when no row can move', () => {
    const still = [
      stored({ replyBy: 'when-free', receivedAt: NOW - 8 * DAY }),
      stored({ replyBy: 'when-free', askKind: 'fyi' }),
      stored({ replyBy: 'today', judgedAt: NOW - 30 * DAY }),
      stored({ state: 'snoozed', snoozedUntil: NOW + DAY }),
    ];
    expect(nextLayoutChange(still, NOW)).toBeUndefined();
  });
});
