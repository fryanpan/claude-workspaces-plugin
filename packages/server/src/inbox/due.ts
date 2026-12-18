/**
 * When a row needs an answer, as an instant.
 *
 * The reader's `replyBy` is relative to the moment it was judged, so a row
 * marked "this-week" on Monday is due on Saturday and has to move up the
 * list as the days pass. `judgedAt` on the row is that moment; a row stored
 * before the field existed is read as judged when its message arrived.
 *
 * A date the message itself names (`stated`) is due that day. When a row has
 * both, the earlier one is its due time.
 *
 * A row whose snooze has ended is due at that moment, whatever else it says:
 * Bryan chose the time. That holds until he acts on the row, a new message
 * arrives, or seven days pass (`snoozeReturnAt`).
 *
 * Every other due time is 18:00 on the Pacific wall clock, and every
 * comparison is between Pacific calendar days, so daylight saving moves
 * neither and a row's group changes only at Pacific midnight.
 */
import { instantForLocal, zonedParts } from '@claude-workspaces/core/schedule-timezone';
import type { InboxRow, ReplyBy } from './types.ts';

const INBOX_ZONE = 'America/Los_Angeles';
const DUE_HOUR = 18;
const DAY_MS = 86_400_000;

/** How many days after the judgement each answer falls due. */
const DAYS_ON: Record<ReplyBy, number | undefined> = {
  today: 0,
  tomorrow: 1,
  'this-week': 5,
  'when-free': undefined,
};

/** The Pacific calendar day an instant falls on, as a count of days. */
export function pacificDay(instant: number): number {
  const p = zonedParts(instant, INBOX_ZONE);
  return Math.floor(Date.UTC(p.year, p.month - 1, p.day) / DAY_MS);
}

/** The instant the Pacific clock reads `hour`:00 on a `pacificDay` number. */
function instantOn(day: number, hour: number): number {
  const d = new Date(day * DAY_MS);
  return instantForLocal(
    INBOX_ZONE,
    d.getUTCFullYear(),
    d.getUTCMonth() + 1,
    d.getUTCDate(),
    hour,
    0,
  );
}

/** The first Pacific midnight after `now`. */
export const nextPacificMidnight = (now: number): number => instantOn(pacificDay(now) + 1, 0);

/** Overdue by more than this many days is no longer "answer it today". */
export const LONG_OVERDUE_DAYS = 7;

/**
 * When the row's snooze ended, while that is still why it is on the list:
 * its last history entry is that return, at most seven Pacific days ago. His
 * next tap and the next message each add an entry after it.
 */
export function snoozeReturnAt(row: Pick<InboxRow, 'history'>, now: number): number | undefined {
  const last = row.history.at(-1);
  if (last?.why !== 'snooze-ended') return undefined;
  return pacificDay(now) - pacificDay(last.at) <= LONG_OVERDUE_DAYS ? last.at : undefined;
}

/** When the row's answer is due as of `now`, or undefined when nothing says. */
export function dueAt(
  row: Pick<InboxRow, 'replyBy' | 'stated' | 'judgedAt' | 'receivedAt' | 'history'>,
  now: number,
): number | undefined {
  const returned = snoozeReturnAt(row, now);
  if (returned !== undefined) return returned;
  const ahead = DAYS_ON[row.replyBy];
  const judged =
    ahead === undefined
      ? undefined
      : instantOn(pacificDay(row.judgedAt ?? row.receivedAt) + ahead, DUE_HOUR);
  const day = row.stated === undefined ? Number.NaN : Date.parse(`${row.stated}T00:00:00Z`);
  const stated = Number.isNaN(day) ? undefined : instantOn(Math.floor(day / DAY_MS), DUE_HOUR);
  if (judged === undefined) return stated;
  return stated === undefined ? judged : Math.min(judged, stated);
}

/**
 * Which group of the list a due time belongs to now, 0 first: due today or
 * overdue by up to seven days; due tomorrow; due within seven days, or
 * overdue by longer than that; everything else.
 */
export function dueGroup(due: number | undefined, now: number): 0 | 1 | 2 | 3 {
  if (due === undefined) return 3;
  const days = pacificDay(due) - pacificDay(now);
  if (days < -LONG_OVERDUE_DAYS) return 2;
  if (days <= 0) return 0;
  if (days === 1) return 1;
  return days <= 7 ? 2 : 3;
}

/** Whether a due time's group can still change as days pass: once a row is
 *  long overdue it stays where it is. */
export const dueGroupMoves = (due: number, now: number): boolean =>
  pacificDay(due) - pacificDay(now) >= -LONG_OVERDUE_DAYS;
