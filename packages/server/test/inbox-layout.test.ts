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
