/**
 * The order of the lines inside Incoming Messages. Agents rank the lines
 * and nothing else: the front page's sections keep a fixed order.
 *
 * A line whose snooze has ended comes first, the newest return before the
 * others: Bryan chose that moment, so he sees the line when it comes. After
 * those, `fyi` lines never rank above a line that asks for something. Then
 * when the answer is due, measured from now (`due.ts`), so a line climbs as
 * its day comes. Then the project order the front page shows, then that board's goal
 * order, then a sender Bryan has written to before, then the newest message.
 */
import { dueAt, dueGroup, snoozeReturnAt } from './due.ts';
import type { InboxGoalRef, InboxRow } from './types.ts';

const LAST = Number.MAX_SAFE_INTEGER;

export interface RankContext {
  /** 1-based project rank of a board on the front page. */
  projectRank: (workspaceId: string) => number | undefined;
  /** 0-based place of a goal in its board's goal order. */
  goalIndex: (goal: InboxGoalRef) => number | undefined;
  now: number;
}

export function rankRows(rows: readonly InboxRow[], ctx: RankContext): InboxRow[] {
  const first = (r: InboxRow): [number, number] => {
    const returned = snoozeReturnAt(r, ctx.now);
    if (returned !== undefined) return [0, -returned];
    return [r.askKind === 'fyi' ? 2 : 1, dueGroup(dueAt(r, ctx.now), ctx.now)];
  };
  const key = (r: InboxRow): number[] => [
    ...first(r),
    r.goal ? (ctx.projectRank(r.goal.workspaceId) ?? LAST) : LAST,
    r.goal ? (ctx.goalIndex(r.goal) ?? LAST) : LAST,
    r.senderKnown ? 0 : 1,
    -r.receivedAt,
  ];
  const keyed = rows.map((row) => ({ row, key: key(row) }));
  keyed.sort((a, b) => {
    for (let i = 0; i < a.key.length; i++) {
      const d = (a.key[i] ?? 0) - (b.key[i] ?? 0);
      if (d !== 0) return d;
    }
    return a.row.id.localeCompare(b.row.id);
  });
  return keyed.map((k) => k.row);
}
