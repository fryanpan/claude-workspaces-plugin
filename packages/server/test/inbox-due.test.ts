/**
 * When a row is due (`inbox/due.ts`): the reader's relative answer counted
 * from when it was judged, the date a message names, 18:00 Pacific on both
 * sides of a clock change, and the group a due time falls in as days pass.
 */
import { describe, expect, it } from 'bun:test';
import {
  dueAt,
  dueGroup,
  dueGroupMoves,
  nextPacificMidnight,
  snoozeReturnAt,
} from '../src/inbox/due.ts';
import { NOW, stored } from './inbox-fixtures.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** 18:00 Pacific on 2 October 2026, the day NOW falls on. */
const TODAY_18 = Date.UTC(2026, 9, 3, 1, 0, 0);

describe('dueAt', () => {
  it('is 18:00 Pacific on the day each answer names, counted from the judgement', () => {
    const due = (replyBy: 'today' | 'tomorrow' | 'this-week' | 'when-free') =>
      dueAt(stored({ replyBy, judgedAt: NOW }), NOW);
    expect(due('today')).toBe(TODAY_18);
    expect(due('tomorrow')).toBe(TODAY_18 + DAY);
    expect(due('this-week')).toBe(TODAY_18 + 5 * DAY);
    expect(due('when-free')).toBeUndefined();
  });

  it('counts from the Pacific day, not the UTC one', () => {
    // 22:30 Pacific on the 2nd is already the 3rd in UTC.
    const late = Date.UTC(2026, 9, 3, 5, 30, 0);
    expect(dueAt(stored({ replyBy: 'today', judgedAt: late }), NOW)).toBe(TODAY_18);
  });

  it('reads a row with no judgement time as judged when its message arrived', () => {
    const old = stored({ replyBy: 'tomorrow', receivedAt: NOW - 3 * DAY });
    expect(dueAt(old, NOW)).toBe(TODAY_18 - 2 * DAY);
  });

  it('takes the earlier of the stated date and the judgement', () => {
    const soon = stored({ replyBy: 'this-week', judgedAt: NOW, stated: '2026-10-03' });
    expect(dueAt(soon, NOW)).toBe(TODAY_18 + DAY);
    const far = stored({ replyBy: 'tomorrow', judgedAt: NOW, stated: '2026-10-20' });
    expect(dueAt(far, NOW)).toBe(TODAY_18 + DAY);
    const only = stored({ replyBy: 'when-free', judgedAt: NOW, stated: '2026-10-05' });
    expect(dueAt(only, NOW)).toBe(TODAY_18 + 3 * DAY);
  });

  it('stays at 18:00 across both clock changes', () => {
    // The clocks go back on 1 November 2026 and forward on 8 March 2026.
    const autumn = stored({ replyBy: 'tomorrow', judgedAt: Date.UTC(2026, 9, 31, 19) });
    expect(dueAt(autumn, NOW)).toBe(Date.UTC(2026, 10, 2, 2));
    const spring = stored({ replyBy: 'tomorrow', judgedAt: Date.UTC(2026, 2, 7, 20) });
    expect(dueAt(spring, NOW)).toBe(Date.UTC(2026, 2, 9, 1));
  });
});

describe('a row whose snooze ended', () => {
  const back = (over: Parameters<typeof stored>[0] = {}) =>
    stored({
      history: [
        { at: NOW - DAY, from: 'open', to: 'snoozed', by: 'owner', snoozedUntil: NOW },
        { at: NOW, from: 'snoozed', to: 'open', by: 'owner', why: 'snooze-ended' },
      ],
      ...over,
    });

  it('is due at that moment, whatever its answer or its date says', () => {
    expect(dueAt(back({ replyBy: 'when-free' }), NOW)).toBe(NOW);
    expect(dueAt(back({ replyBy: 'this-week', judgedAt: NOW }), NOW)).toBe(NOW);
    expect(dueAt(back({ stated: '2026-09-01' }), NOW)).toBe(NOW);
  });

  it('keeps that for seven days, then goes by the row again', () => {
    const row = back({ replyBy: 'when-free' });
    expect(snoozeReturnAt(row, NOW + 7 * DAY)).toBe(NOW);
    expect(dueGroup(dueAt(row, NOW + 7 * DAY), NOW + 7 * DAY)).toBe(0);
    expect(snoozeReturnAt(row, NOW + 8 * DAY)).toBeUndefined();
    expect(dueAt(row, NOW + 8 * DAY)).toBeUndefined();
  });
});

describe('dueGroup', () => {
  const at = (days: number) => dueGroup(TODAY_18 + days * DAY, NOW);

  it('is today and overdue, then tomorrow, then the week and the long overdue, then the rest', () => {
    expect([0, -1, -7].map(at)).toEqual([0, 0, 0]);
    expect(at(1)).toBe(1);
    expect([2, 7, -8, -60].map(at)).toEqual([2, 2, 2, 2]);
    expect(at(8)).toBe(3);
    expect(dueGroup(undefined, NOW)).toBe(3);
  });

  it('stays in the first group for the rest of the day once 18:00 has passed', () => {
    expect(dueGroup(TODAY_18, TODAY_18 + 2 * HOUR)).toBe(0);
  });

  it('moves a "this-week" row up as its day comes', () => {
    const due = dueAt(stored({ replyBy: 'this-week', judgedAt: NOW }), NOW) ?? 0;
    const seen = [0, 3, 4, 5, 12, 13].map((d) => dueGroup(due, NOW + d * DAY));
    expect(seen).toEqual([2, 2, 1, 0, 0, 2]);
  });

  it('stops moving once a row is long overdue', () => {
    expect(dueGroupMoves(TODAY_18 - 7 * DAY, NOW)).toBe(true);
    expect(dueGroupMoves(TODAY_18 - 8 * DAY, NOW)).toBe(false);
  });
});

describe('nextPacificMidnight', () => {
  it('is the next one, on an ordinary day and on the day the clocks go back', () => {
    expect(nextPacificMidnight(NOW)).toBe(Date.UTC(2026, 9, 3, 7));
    expect(nextPacificMidnight(Date.UTC(2026, 9, 3, 7))).toBe(Date.UTC(2026, 9, 4, 7));
    expect(nextPacificMidnight(Date.UTC(2026, 10, 1, 8))).toBe(Date.UTC(2026, 10, 2, 8));
  });
});
