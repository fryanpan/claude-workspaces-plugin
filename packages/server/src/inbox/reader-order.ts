/**
 * The order the inbox reader gave Incoming Messages, and how the list is
 * arranged around it.
 *
 * The reader names open rows best first, and they show in that order. Rows
 * it did not name are placed by the due-time rule (`rank.ts`): one due today
 * or overdue goes above the first placed row that is not due today, and any
 * other goes after the placed rows. A row whose snooze has ended stays above
 * them all, named or not, the newest return first, because Bryan chose that
 * time.
 *
 * An order lapses after 36 hours, so a reader that stops cannot hold the
 * list still. One row's place lapses sooner, when a later post changes what
 * the reader judged (`store.ts`).
 */
import { dueAt, dueGroup, snoozeReturnAt } from './due.ts';
import type { InboxRow } from './types.ts';

/** At most this many rows in one order. */
export const MAX_ORDER = 40;

const ORDER_LASTS_MS = 36 * 3_600_000;

export interface InboxOrder {
  /** When the reader gave it. */
  at: number;
  /** `dedupeKey`s, best first. */
  keys: string[];
}

/** When this order lapses, or undefined when it has or places nothing. */
export function orderLapsesAt(order: InboxOrder | undefined, now: number): number | undefined {
  if (!order || order.keys.length === 0) return undefined;
  const at = order.at + ORDER_LASTS_MS;
  return at > now ? at : undefined;
}

/** The rows the order places now, best first. */
export function placedRows(
  rows: readonly InboxRow[],
  order: InboxOrder | undefined,
  now: number,
): InboxRow[] {
  if (!order || orderLapsesAt(order, now) === undefined) return [];
  const byKey = new Map(rows.map((r) => [r.dedupeKey, r]));
  return order.keys.flatMap((key) => {
    const row = byKey.get(key);
    return row && snoozeReturnAt(row, now) === undefined ? [row] : [];
  });
}

/** The whole list around the placed rows. `unplaced` is every other row
 *  that does not fold, in the due rule's order. */
export function aroundPlaced(
  placed: readonly InboxRow[],
  unplaced: readonly InboxRow[],
  now: number,
): InboxRow[] {
  if (placed.length === 0) return [...unplaced];
  const dueToday = (r: InboxRow): boolean => dueGroup(dueAt(r, now), now) === 0;
  const returned = unplaced.filter((r) => snoozeReturnAt(r, now) !== undefined);
  const others = unplaced.filter((r) => snoozeReturnAt(r, now) === undefined);
  const first = placed.findIndex((r) => !dueToday(r));
  const cut = first < 0 ? placed.length : first;
  return [
    ...returned,
    ...placed.slice(0, cut),
    ...others.filter(dueToday),
    ...placed.slice(cut),
    ...others.filter((r) => !dueToday(r)),
  ];
}
