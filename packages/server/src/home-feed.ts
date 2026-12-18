/**
 * The home feed: the fixed schema one board server hands Bryan's Home on
 * another machine, and the check that Home runs on every row it receives.
 *
 * Bryan's Home on the Mac lists review items from boards held by project
 * servers in the cloud (`home-remotes.ts` pulls them). A project server is
 * the less trusted side of that pull: if one is compromised, what it answers
 * is the one way it can put anything in front of Bryan on the Mac's origin.
 * So the Mac reads its answer as data in this schema and nothing more:
 *
 *  - **Field by field.** Each row is rebuilt from the fields named here, each
 *    checked for type and length. A field not named here is dropped. A row
 *    missing or failing a required field is dropped whole and counted.
 *  - **Content part by part.** A row's optional detail and options
 *    (`home-feed-item.ts`) are checked the same way, but a bad one is dropped
 *    alone: the row stays, and its card says something is missing.
 *  - **Text only.** Nothing here is markup. The renderer
 *    (`landing-remote.ts`) escapes every field and never parses one as
 *    markdown or HTML.
 *  - **Links only to that server's boards.** A row's `href` survives only as
 *    a same-origin path under `/workspaces/<board>/`, for a board the routing
 *    table says that server holds. Any other link is dropped from the row and
 *    counted; the row stays, as text.
 *
 * The remote side builds the same shape from its own queue (`homeFeedOf`),
 * so both ends spell the schema from one file.
 */
import type { HomeItemContent } from '@claude-workspaces/core';
import { pageThreadHref } from '@claude-workspaces/core/page-thread-link';
import { boardIdOfPath } from '../../../infra/board-router-worker/worker.js';
import type { CrossReviewItem } from './cross-review-queue.ts';
import { taskDeepLink } from './home-brief.ts';
import { UNSAFE_TEXT, clip, contentsWithin, readItemContent, text } from './home-feed-item.ts';
import { AGENT_ID_RE } from './identities.ts';

export const HOME_FEED_VERSION = 1;

/** The most rows one board's feed may carry; the rest are dropped and counted. */
export const MAX_FEED_ROWS = 200;

const ROW_KINDS = ['task-review', 'task-thread', 'goal-thread', 'doc-thread'] as const;
export type HomeFeedRowKind = (typeof ROW_KINDS)[number];

/** The most bytes one feed answer may be: what Home reads, at most. */
export const MAX_FEED_BYTES = 1_000_000;
/** What the sending side keeps its own answer under, leaving room for the
 *  board's name, its lead and its escalation. */
const FEED_BUDGET = 900_000;

/** One review item, as Home on another machine may show it. */
export interface HomeFeedRow {
  key: string;
  kind: HomeFeedRowKind;
  /** What the item is about: a task title or a doc's label. */
  title: string;
  /** The question itself, as the remote clipped it. */
  ask: string;
  askedBy: string;
  /** When the wait began, epoch ms. */
  since: number;
  /** Where the item opens on its own board, when the link passed the check. */
  href?: string;
  /** The item's detail and options, for its card on Home
   *  (`home-feed-item.ts`). Additive: a server too old to send it leaves the
   *  row with its question and its link. */
  content?: HomeItemContent;
}

/**
 * The board's own stall escalation, while nobody is on it
 * (`stall-escalation.ts`): when its server first found it dead, how many
 * tasks are stuck, and the agent id holding the lead seat. Numbers and one
 * plain id only, so nothing a compromised remote writes here reaches Team
 * Lead as words (`remote-escalations.ts` builds the frame from these).
 */
export interface HomeFeedEscalation {
  deadSince: number;
  stuck: number;
  lead?: string;
}

/**
 * The board's lead, as Team Lead elsewhere reads its status
 * (`lead-status.ts`): who holds the seat, whether that session can be
 * reached now, and when it last sent a heartbeat and last called a tool. Times and
 * one plain id, for the reason `HomeFeedEscalation` gives.
 */
export interface HomeFeedLead {
  agentId?: string;
  live: boolean;
  lastSeenAt?: number;
  lastToolCallAt?: number;
}

export interface HomeFeed {
  v: typeof HOME_FEED_VERSION;
  boardId: string;
  boardName: string;
  rows: HomeFeedRow[];
  /** Absent while somebody is on the board. Additive: an older Mac drops it. */
  escalation?: HomeFeedEscalation;
  /** Additive, like `escalation`. */
  lead?: HomeFeedLead;
  /** When something last happened on the board (`boardLastActivity`), epoch
   *  ms. Additive, like `escalation`: a server too old to send it leaves Home
   *  without a time for the board, and an older Mac drops it. */
  lastActivity?: number;
}

/** The longest text each field keeps. Longer is refused, not clipped, so a
 *  row is never shown as something the remote did not send. */
const LIMITS = { key: 512, title: 500, ask: 4000, askedBy: 200, boardName: 200, href: 2048 };

/** Any epoch-ms time from 2000 to 2100. */
function time(value: unknown): number | null {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 946_684_800_000 &&
    value < 4_102_444_800_000
    ? value
    : null;
}

const LINK_BASE = 'https://home-feed.invalid';

/**
 * The link, when it is a same-origin path to one of `boards` and nothing
 * else; undefined otherwise. The string must survive URL parsing unchanged,
 * so a backslash, a dot segment, a scheme, a host or an encoded trick that
 * the parser would rewrite is refused rather than normalized.
 */
export function boardHref(value: unknown, boards: ReadonlySet<string>): string | undefined {
  if (typeof value !== 'string' || value.length > LIMITS.href) return undefined;
  if (!value.startsWith('/workspaces/') || /[\s\\]/.test(value)) return undefined;
  let url: URL;
  try {
    url = new URL(value, LINK_BASE);
  } catch {
    return undefined;
  }
  if (url.origin !== LINK_BASE) return undefined;
  if (`${url.pathname}${url.search}${url.hash}` !== value) return undefined;
  const board = boardIdOfPath(url.pathname);
  return board !== null && boards.has(board) ? value : undefined;
}

export interface ReadFeed {
  boardName: string;
  rows: HomeFeedRow[];
  /** Rows refused whole: a required field missing or bad, or past the cap. */
  dropped: number;
  /** Rows kept with their link removed, because it pointed anywhere but
   *  this server's own boards. */
  linksRefused: number;
  /** Present only when the remote sent one that passed `readEscalation`. */
  escalation?: HomeFeedEscalation;
  /** Present only when the remote sent one that passed `readLead`. */
  lead?: HomeFeedLead;
  /** Present only when the remote sent a plausible epoch-ms time. */
  lastActivity?: number;
}

/** The most stuck tasks an escalation may claim; more is refused. */
const MAX_STUCK = 10_000;

/** The escalation, or undefined when it is absent or any number is bad. A
 *  bad lead id is dropped alone: the board is still dead without it. */
export function readEscalation(raw: unknown): HomeFeedEscalation | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const e = raw as Record<string, unknown>;
  const deadSince = time(e.deadSince);
  const stuck = e.stuck;
  if (deadSince === null) return undefined;
  if (typeof stuck !== 'number' || !Number.isInteger(stuck) || stuck < 1 || stuck > MAX_STUCK) {
    return undefined;
  }
  const lead = agentId(e.lead);
  return { deadSince, stuck, ...(lead !== undefined ? { lead } : {}) };
}

/** Any id the server accepts for an agent (`identities.ts`), minus the
 *  controls and bidi overrides no text field here may carry. */
function agentId(value: unknown): string | undefined {
  return typeof value === 'string' && AGENT_ID_RE.test(value) && !UNSAFE_TEXT.test(value)
    ? value
    : undefined;
}

/** The lead's status, or undefined when absent or `live` is not a boolean.
 *  A bad id or time is dropped alone. */
export function readLead(raw: unknown): HomeFeedLead | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const l = raw as Record<string, unknown>;
  if (typeof l.live !== 'boolean') return undefined;
  const id = agentId(l.agentId);
  const lastSeenAt = time(l.lastSeenAt);
  const lastToolCallAt = time(l.lastToolCallAt);
  return {
    ...(id !== undefined ? { agentId: id } : {}),
    live: l.live,
    ...(lastSeenAt !== null ? { lastSeenAt } : {}),
    ...(lastToolCallAt !== null ? { lastToolCallAt } : {}),
  };
}

/**
 * Read one board's feed as the remote answered it. Null when the answer is
 * not a feed for `boardId` at all: not an object, another version, or
 * another board. `boards` is the set the routing table says this remote
 * holds, which is where a link may point.
 */
export function readHomeFeed(
  raw: unknown,
  boardId: string,
  boards: ReadonlySet<string>,
): ReadFeed | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const feed = raw as Record<string, unknown>;
  if (feed.v !== HOME_FEED_VERSION || feed.boardId !== boardId) return null;
  if (!Array.isArray(feed.rows)) return null;
  const boardName = text(feed.boardName, LIMITS.boardName) ?? boardId;
  const rows: HomeFeedRow[] = [];
  let dropped = 0;
  let linksRefused = 0;
  const seen = new Set<string>();
  for (const entry of feed.rows) {
    if (rows.length >= MAX_FEED_ROWS) {
      dropped += 1;
      continue;
    }
    const row = readRow(entry);
    if (!row || seen.has(row.key)) {
      dropped += 1;
      continue;
    }
    seen.add(row.key);
    const href = boardHref((entry as Record<string, unknown>).href, boards);
    if (href) row.href = href;
    else if ((entry as Record<string, unknown>).href !== undefined) linksRefused += 1;
    const content = readItemContent((entry as Record<string, unknown>).content);
    if (content) row.content = content;
    rows.push(row);
  }
  const escalation = readEscalation(feed.escalation);
  const lead = readLead(feed.lead);
  const lastActivity = time(feed.lastActivity);
  return {
    boardName,
    rows,
    dropped,
    linksRefused,
    ...(escalation ? { escalation } : {}),
    ...(lead ? { lead } : {}),
    ...(lastActivity !== null ? { lastActivity } : {}),
  };
}

function readRow(entry: unknown): HomeFeedRow | null {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const r = entry as Record<string, unknown>;
  const key = text(r.key, LIMITS.key);
  const kind = ROW_KINDS.find((k) => k === r.kind);
  const title = text(r.title, LIMITS.title);
  const ask = text(r.ask, LIMITS.ask, 0);
  const askedBy = text(r.askedBy, LIMITS.askedBy, 0);
  const since = time(r.since);
  if (key === null || !kind || title === null || ask === null || askedBy === null) return null;
  if (since === null) return null;
  return { key, kind, title, ask, askedBy, since };
}

/** Where an item opens on its own board, as the board's own Home links it. */
export function itemHref(item: CrossReviewItem): string {
  const ws = item.workspaceId;
  if (item.kind === 'task-review' || item.kind === 'task-thread') {
    return taskDeepLink(ws, item.taskId ?? '');
  }
  const board = `/workspaces/${encodeURIComponent(ws)}`;
  if (item.kind === 'goal-thread') return `${board}?goal=${encodeURIComponent(item.taskId ?? '')}`;
  const doc = encodeURIComponent(item.docId);
  if (item.docType === 'app') return pageThreadHref(`${board}/apps/${doc}/`, item.threadId);
  const surface = item.docType === 'mockup' ? 'mockups' : 'docs';
  return pageThreadHref(`${board}/${surface}/${doc}`, item.threadId);
}

/** The remote side: one board's open items in the fixed schema, queue order,
 *  its escalation while nobody is on it, its lead's status, and when
 *  something last happened on it. */
export function homeFeedOf(
  boardId: string,
  boardName: string,
  items: readonly CrossReviewItem[],
  escalation?: HomeFeedEscalation,
  lead?: HomeFeedLead,
  lastActivity?: number,
): HomeFeed {
  const sent = items.filter((i) => i.workspaceId === boardId).slice(0, MAX_FEED_ROWS);
  const rows: HomeFeedRow[] = sent.map((item) => ({
    key: item.key,
    kind: item.kind,
    title: clip(item.title || item.key, LIMITS.title),
    ask: clip(item.ask, LIMITS.ask),
    askedBy: clip(item.askedBy, LIMITS.askedBy),
    since: item.since,
    href: itemHref(item),
  }));
  // The rows come first; their content takes what is left of the answer.
  const budget = FEED_BUDGET - Buffer.byteLength(JSON.stringify(rows));
  const contents = contentsWithin(sent, budget);
  rows.forEach((row, i) => {
    const content = contents[i];
    if (!content) return;
    const askCut = (sent[i]?.ask.length ?? 0) > LIMITS.ask;
    row.content = askCut ? { ...content, cut: true } : content;
  });
  return {
    v: HOME_FEED_VERSION,
    boardId,
    boardName: clip(boardName, LIMITS.boardName),
    rows,
    ...(escalation ? { escalation } : {}),
    ...(lead ? { lead } : {}),
    ...(lastActivity ? { lastActivity } : {}),
  };
}
