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
 * A board is left out when it is retired (`projects` holds none) or private
 * (`isPrivate`), and a row matched to a private board reads as matched to no
 * goal.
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

/** Where Home shows an open row: among the visible lines, behind "N more",
 *  or under "Show N later". */
export type InboxPlace = 'top' | 'more' | 'later';

interface RowFacts {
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

export interface ReadbackRow extends RowFacts {
  place: InboxPlace;
}

export interface ReadbackOutcome extends RowFacts {
  what: 'snoozed' | 'removed' | 'dismissed' | 'answered';
  at: number;
  /** `owner` is Bryan, on the page or in the message's own app. */
  by: 'owner' | 'agent';
  /** True when the row is open again: the snooze ended, or a new message. */
  openAgain: boolean;
  snoozedUntil?: number;
  reason?: DismissReason;
}

export interface ReadbackBoard {
  workspaceId: string;
  name: string;
  goals: Array<{ goalId: string; title: string }>;
}

export interface InboxReadback {
  open: ReadbackRow[];
  recent: ReadbackOutcome[];
  boards: ReadbackBoard[];
}

export interface ReadbackDeps {
  store: Pick<InboxStore, 'list' | 'lastPass'>;
  taskStore: Pick<TaskStore, 'getWorkspace' | 'listGoalRows'>;
  /** Home's projects, best first, retired boards already left out. */
  projects: ReadonlyArray<{ workspaceId: string; name: string; rank: number }>;
  /** Whether a board's content is marked to stay where it is. */
  isPrivate: (workspaceId: string) => boolean;
  now: number;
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

export function inboxReadback(deps: ReadbackDeps): InboxReadback {
  const { store, taskStore, projects, now } = deps;
  const order = homeOrder({
    store,
    taskStore,
    rankOf: new Map(projects.map((p) => [p.workspaceId, p.rank])),
    now,
  });
  const visible = projects.filter((p) => !deps.isPrivate(p.workspaceId));
  const visibleIds = new Set(visible.map((p) => p.workspaceId));
  const facts = (r: InboxRow): RowFacts => {
    const due = dueAt(r, now);
    return {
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

  const { main, later } = layoutInbox(order);
  // The place is counted before answered lines are dropped: one Bryan has
  // just answered still takes a visible line on Home.
  const placed: Array<[InboxPlace, InboxRow]> = [];
  for (const [i, row] of main.entries())
    placed.push([i < INBOX_VISIBLE_LINES ? 'top' : 'more', row]);
  for (const row of later) placed.push(['later', row]);
  const open = placed
    .filter(([, row]) => row.state === 'open')
    .map(([place, row]): ReadbackRow => ({ place, ...facts(row) }));

  const recent = order.rows
    .flatMap((row): ReadbackOutcome[] => {
      const h = lastOutcome(row);
      if (!h || now - h.at > READBACK_PAST_MS) return [];
      return [
        {
          what: whatHappened(h),
          at: h.at,
          // The reader's own `answered` records a reply Bryan sent elsewhere.
          by: h.by === 'agent' ? 'agent' : 'owner',
          openAgain: row.state === 'open',
          ...(h.snoozedUntil === undefined ? {} : { snoozedUntil: h.snoozedUntil }),
          ...(h.dismissReason === undefined ? {} : { reason: h.dismissReason }),
          ...facts(row),
        },
      ];
    })
    .sort((a, b) => b.at - a.at);

  const boards = visible.map((p): ReadbackBoard => {
    const rows = new Map(taskStore.listGoalRows(p.workspaceId).map((g) => [g.id, g]));
    const goals = taskStore.getWorkspace(p.workspaceId)?.goals ?? [];
    return {
      workspaceId: p.workspaceId,
      name: p.name,
      goals: goals
        .filter((g) => {
          const row = rows.get(g.id);
          if (isReservedGoalId(g.id)) return false;
          return !row || (row.status !== 'done' && !isArchived(row));
        })
        .map((g) => ({ goalId: g.id, title: g.title })),
    };
  });
  return { open, recent, boards };
}
