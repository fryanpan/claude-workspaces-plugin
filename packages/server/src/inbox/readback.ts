/**
 * What the inbox reader may read back: its own list in the order Home shows
 * it, what became of rows in the last fortnight, and the goals it is asked
 * to match messages to (`GET /inbox/rows`, the reader alone).
 *
 * Built field by field from an allowed list, so a field added to the row
 * later is withheld until somebody adds it here. Never in it: the message
 * text, the sender key and the link.
 *
 * The order is `layoutInbox` over `homeOrder`, the two calls the front page
 * makes, so this cannot report an order Bryan does not see.
 *
 * The whole answer stays under `READBACK_MAX_BYTES`: each list has a most it
 * may hold, rows come off the end of a list that is too long in bytes, and a
 * count beside each list says how many were left out.
 *
 * A board is left out when it is retired (`projects` holds none), private
 * (`isPrivate`) or without a live goal, and a row matched to a private board
 * reads as matched to no goal.
 */
import { isArchived } from '../task-fields.ts';
import { isReservedGoalId } from '../task-goals.ts';
import type { TaskStore } from '../tasks.ts';
import { dueAt } from './due.ts';
import { homeOrder } from './landing.ts';
import { INBOX_VISIBLE_LINES, layoutInbox } from './layout.ts';
import type { InboxStore } from './store.ts';
import type {
  AskKind,
  DismissReason,
  InboxGoalRef,
  InboxHistoryEntry,
  InboxRow,
  ReplyBy,
} from './types.ts';

/** How far back the read-back says what became of a row. */
export const READBACK_PAST_MS = 14 * 86_400_000;

/** The most the whole answer may take. A longer tool answer is written to a
 *  file, which the reader has no tool to open. */
export const READBACK_MAX_BYTES = 20_000;
/** Kept free of it for what the route adds (`recheckDue`, `readAgain`). */
export const READBACK_NOTES_BYTES = 1_000;
export const READBACK_OPEN = 20;
export const READBACK_RECENT = 40;
export const READBACK_BOARDS = 12;
export const READBACK_GOALS = 8;
/** A goal title has no limit of its own, so one is cut here, in characters. */
const TITLE_MAX = 80;

/** What each list may take, in bytes, when the answer is over the limit; only
 *  a list over its share is cut. They add up to 500 less than the limit
 *  without the notes, which the counts fit in, so an answer over the limit has
 *  a list over its share. */
const SHARE = { open: 8_500, recent: 5_000, boards: 5_000 };

/** Where Home shows an open row: among the visible lines, behind "N more",
 *  or under "Show N later". */
export type InboxPlace = 'top' | 'more' | 'later';

export interface ReadbackRow {
  place: InboxPlace;
  /** Whether the reader's own order put it there, rather than the due rule. */
  placedByReader: boolean;
  dedupeKey: string;
  purpose: string;
  senderLabel: string;
  askKind: AskKind;
  replyBy: ReplyBy;
  stated?: string;
  /** When the answer is due, ms; absent when nothing says. */
  dueAt?: number;
  goal: InboxGoalRef | null;
  receivedAt: number;
  messageCount: number;
}

export interface ReadbackOutcome {
  dedupeKey: string;
  senderLabel: string;
  what: 'snoozed' | 'removed' | 'dismissed' | 'answered';
  at: number;
  /** `owner` is Bryan, on the page or in the message's own app. */
  by: 'owner' | 'agent';
  /** True when the row is open again: the snooze ended, or a new message. */
  openAgain: boolean;
  reason?: DismissReason;
}

export interface ReadbackBoard {
  workspaceId: string;
  goals: Array<{ goalId: string; title: string }>;
  /** Live goals of this board past `READBACK_GOALS`; absent when none. */
  goalsLeftOut?: number;
}

export interface InboxReadback {
  /** One page of the open rows, from `offset`. */
  open: ReadbackRow[];
  /** Open rows after this page. */
  openLeftOut: number;
  /** The `offset` of the next page; absent on the last one. */
  nextOffset?: number;
  recent: ReadbackOutcome[];
  recentLeftOut: number;
  boards: ReadbackBoard[];
  boardsLeftOut: number;
}

export interface ReadbackDeps {
  store: Pick<InboxStore, 'list' | 'lastPass' | 'order'>;
  taskStore: Pick<TaskStore, 'getWorkspace' | 'listGoalRows'>;
  /** Home's projects, best first, retired boards already left out. */
  projects: ReadonlyArray<{ workspaceId: string; rank: number; remote?: true }>;
  /** Whether a board's content is marked to stay where it is. */
  isPrivate: (workspaceId: string) => boolean;
  now: number;
  /** How many open rows to skip. */
  offset?: number;
}

/** A row's last move off the list, unless Bryan took it back himself. A
 *  snooze ending and a new message also reopen a row, and neither undoes
 *  what he did with it. */
function lastOutcome(row: InboxRow): InboxHistoryEntry | undefined {
  let i = row.history.length - 1;
  while (i >= 0 && row.history[i]?.to === 'open') i -= 1;
  const after = row.history[i + 1];
  return after?.by === 'owner' && after.why !== 'snooze-ended' ? undefined : row.history[i];
}

function whatHappened(h: InboxHistoryEntry): ReadbackOutcome['what'] {
  if (h.to === 'snoozed' || h.to === 'answered') return h.to;
  return h.dismissReason === undefined ? 'removed' : 'dismissed';
}

const bytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v));

function shortTitle(title: string): string {
  const chars = [...title];
  return chars.length <= TITLE_MAX ? title : `${chars.slice(0, TITLE_MAX - 1).join('')}…`;
}

/** The answer for these lists, each cut from its end until the whole fits. */
function fit(
  all: { open: ReadbackRow[]; recent: ReadbackOutcome[]; boards: ReadbackBoard[] },
  offset: number,
): InboxReadback {
  const open = all.open.slice(offset, offset + READBACK_OPEN);
  const recent = all.recent.slice(0, READBACK_RECENT);
  const boards = all.boards.slice(0, READBACK_BOARDS);
  for (;;) {
    const openLeftOut = Math.max(0, all.open.length - offset - open.length);
    const out: InboxReadback = {
      open,
      openLeftOut,
      ...(openLeftOut === 0 ? {} : { nextOffset: offset + open.length }),
      recent,
      recentLeftOut: all.recent.length - recent.length,
      boards,
      boardsLeftOut: all.boards.length - boards.length,
    };
    if (bytes(out) < READBACK_MAX_BYTES - READBACK_NOTES_BYTES) return out;
    const [longest] = [
      { list: open, over: bytes(open) - SHARE.open },
      { list: recent, over: bytes(recent) - SHARE.recent },
      { list: boards, over: bytes(boards) - SHARE.boards },
    ].sort((a, b) => b.over - a.over);
    if (!longest || longest.list.length === 0) return out;
    longest.list.pop();
  }
}

export function inboxReadback(deps: ReadbackDeps): InboxReadback {
  const { store, taskStore, projects, now } = deps;
  const order = homeOrder({
    store,
    taskStore,
    rankOf: new Map(projects.map((p) => [p.workspaceId, p.rank])),
    now,
  });
  const { main, later, placed: byReader } = layoutInbox(order);
  // A board on another server has no live goals here to match a message to.
  const visible = projects.filter((p) => !p.remote && !deps.isPrivate(p.workspaceId));
  const visibleIds = new Set(visible.map((p) => p.workspaceId));
  const readRow = (place: InboxPlace, r: InboxRow): ReadbackRow => {
    const due = dueAt(r, now);
    return {
      place,
      placedByReader: byReader.has(r.id),
      dedupeKey: r.dedupeKey,
      purpose: r.purpose,
      senderLabel: r.senderLabel,
      askKind: r.askKind,
      replyBy: r.replyBy,
      ...(r.stated === undefined ? {} : { stated: r.stated }),
      ...(due === undefined ? {} : { dueAt: due }),
      goal:
        r.goal && visibleIds.has(r.goal.workspaceId)
          ? { workspaceId: r.goal.workspaceId, goalId: r.goal.goalId }
          : null,
      receivedAt: r.receivedAt,
      messageCount: r.messageCount,
    };
  };

  // The place is counted before answered lines are dropped: one Bryan has
  // just answered still takes a visible line on Home.
  const placed: Array<[InboxPlace, InboxRow]> = [];
  for (const [i, row] of main.entries())
    placed.push([i < INBOX_VISIBLE_LINES ? 'top' : 'more', row]);
  for (const row of later) placed.push(['later', row]);
  const open = placed
    .filter(([, row]) => row.state === 'open')
    .map(([place, row]) => readRow(place, row));

  const recent = order.rows
    .flatMap((row): ReadbackOutcome[] => {
      const h = lastOutcome(row);
      if (!h || now - h.at > READBACK_PAST_MS) return [];
      return [
        {
          dedupeKey: row.dedupeKey,
          senderLabel: row.senderLabel,
          what: whatHappened(h),
          at: h.at,
          // The reader's own `answered` records a reply Bryan sent elsewhere.
          by: h.by === 'agent' ? 'agent' : 'owner',
          openAgain: row.state === 'open',
          ...(h.dismissReason === undefined ? {} : { reason: h.dismissReason }),
        },
      ];
    })
    .sort((a, b) => b.at - a.at);

  const boards = visible.flatMap((p): ReadbackBoard[] => {
    const rows = new Map(taskStore.listGoalRows(p.workspaceId).map((g) => [g.id, g]));
    const live = (taskStore.getWorkspace(p.workspaceId)?.goals ?? []).filter((g) => {
      const row = rows.get(g.id);
      if (isReservedGoalId(g.id)) return false;
      return !row || (row.status !== 'done' && !isArchived(row));
    });
    // With no goal to match a message to, it would only take another's place.
    if (live.length === 0) return [];
    const leftOut = live.length - READBACK_GOALS;
    return [
      {
        workspaceId: p.workspaceId,
        goals: live
          .slice(0, READBACK_GOALS)
          .map((g) => ({ goalId: g.id, title: shortTitle(g.title) })),
        ...(leftOut > 0 ? { goalsLeftOut: leftOut } : {}),
      },
    ];
  });
  return fit({ open, recent, boards }, deps.offset ?? 0);
}
