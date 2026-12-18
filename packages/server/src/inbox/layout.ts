/**
 * Which rows Incoming Messages lists, in what order, and which of them wait
 * under "Show N later".
 *
 * The one answer to that question. The front page's section draws it
 * (`section.ts`) and the reader's read-back reports it (`readback.ts`), so
 * the agent that orders the list reads the order Bryan sees.
 *
 * The reader's own order comes first, and the due-time rule places the rows
 * it did not name (`reader-order.ts`).
 *
 * Folding is a reading of the row at this moment and is never stored: a
 * folded row is still open, and a new message or a new due time brings it
 * back to the list by itself.
 */
import { dueAt, dueGroupMoves, nextPacificMidnight, snoozeReturnAt } from './due.ts';
import { type RankContext, rankRows } from './rank.ts';
import { type InboxOrder, aroundPlaced, orderLapsesAt, placedRows } from './reader-order.ts';
import type { InboxRow } from './types.ts';

/** How many lines show before "N more". */
export const INBOX_VISIBLE_LINES = 5;

/** A row with no due time folds once its message is this old. */
const UNDATED_FOLD_MS = 7 * 86_400_000;

export interface InboxLayoutInput extends RankContext {
  rows: readonly InboxRow[];
  lastPassAt: number | undefined;
  /** The order the reader last gave, lapsed or not. */
  order?: InboxOrder | undefined;
}

export interface InboxLayout {
  /** The list, best first; the first `INBOX_VISIBLE_LINES` show. */
  main: InboxRow[];
  /** The rows under "Show N later", in the same order. */
  later: InboxRow[];
  /** Rows Bryan answered with Send since the last pass, and when. They keep
   *  their place in `main` or `later`. */
  sent: ReadonlyMap<string, number>;
  /** Ids of the rows the reader's order placed (`reader-order.ts`). None of
   *  them is in `later`. */
  placed: ReadonlySet<string>;
}

/** When Bryan's Send from the page answered this row, if no pass has run
 *  since: the line stays, struck through, until one does. */
export function sentAt(row: InboxRow, lastPassAt: number | undefined): number | undefined {
  if (row.state !== 'answered') return undefined;
  const last = row.history.at(-1);
  if (last?.by !== 'owner-send') return undefined;
  return lastPassAt === undefined || last.at > lastPassAt ? last.at : undefined;
}

/** Whether a row waits under "later": nothing is asked, or nothing says when
 *  and the message is a week old. Never one whose snooze has just ended. */
function foldsLater(row: InboxRow, now: number): boolean {
  if (snoozeReturnAt(row, now) !== undefined) return false;
  if (row.askKind === 'fyi') return true;
  return dueAt(row, now) === undefined && now - row.receivedAt >= UNDATED_FOLD_MS;
}

export function layoutInbox(input: InboxLayoutInput): InboxLayout {
  const sent = new Map<string, number>();
  for (const r of input.rows) {
    const at = sentAt(r, input.lastPassAt);
    if (at !== undefined) sent.set(r.id, at);
  }
  const unplaced: InboxRow[] = [];
  const later: InboxRow[] = [];
  const listed = input.rows.filter((r) => r.state === 'open' || sent.has(r.id));
  const inOrder = placedRows(listed, input.order, input.now);
  const placed = new Set(inOrder.map((r) => r.id));
  for (const r of rankRows(listed, input)) {
    if (!placed.has(r.id)) (foldsLater(r, input.now) ? later : unplaced).push(r);
  }
  return { main: aroundPlaced(inOrder, unplaced, input.now), later, sent, placed };
}

/**
 * The next instant at which time alone may move an open row: Pacific
 * midnight while any row's due group can still change, the moment an undated
 * row turns a week old, or the moment the reader's order lapses. Undefined
 * when no row can move.
 */
export function nextLayoutChange(
  rows: readonly InboxRow[],
  now: number,
  order?: InboxOrder | undefined,
): number | undefined {
  const at: number[] = [];
  const lapses = orderLapsesAt(order, now);
  if (lapses !== undefined) at.push(lapses);
  for (const r of rows) {
    if (r.state !== 'open') continue;
    const due = dueAt(r, now);
    if (due !== undefined) {
      if (dueGroupMoves(due, now)) at.push(nextPacificMidnight(now));
    } else if (r.askKind !== 'fyi' && r.receivedAt + UNDATED_FOLD_MS > now) {
      at.push(r.receivedAt + UNDATED_FOLD_MS);
    }
  }
  return at.length === 0 ? undefined : Math.min(...at);
}
