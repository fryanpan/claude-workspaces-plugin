/**
 * Resolve pasted workspace URLs to display titles and status chips — the
 * async half of the "a raw link reads as its title" feature.
 *
 * The renderer (`comment-markdown.ts`) stays synchronous: it emits an anchor
 * whose visible text is the raw URL (or the author's own label, marked
 * `data-ws-custom`), marked `data-ws-link` (+ `data-ws-pending` until
 * resolved), and calls `scheduleLinkTitleHydration`. A beat later this module
 * gathers every pending anchor in the document into route-sized
 * `POST /workspaces/<ws>/links:titles` batches, caches the answers, swaps each bare
 * anchor's TEXT for its title, and appends a status chip when the target is a
 * task or goal (a custom label keeps its words and still gets the chip). The
 * href — and the stored comment — keep the raw URL: conversion is
 * display-only, so it stays correct when a title changes and never rewrites
 * user content.
 *
 * Failure is always the raw URL: an unknown id caches as null and renders as
 * itself; a failed lookup leaves the anchors pending, so a later render
 * retries. Nothing here ever throws into a render path.
 */

import { parseWorkspaceLink } from '@claude-workspaces/core';
import { api } from './doc-path.ts';

/** What one URL resolved to. `status` is null when the target is not a
 *  task/goal — the "no chip" answer, distinct from "never asked". `held`
 *  marks a draft row held behind an unapproved plan: the chip reads "Draft"
 *  instead of the hold's technical status. */
interface LinkInfo {
  title: string | null;
  status: string | null;
  held: boolean;
  /** The board draws the row with its barred ring: an open after-edge. */
  blocked?: boolean;
  /** The target has a review item waiting on the reader. */
  needsReview?: boolean;
}

const cache = new Map<string, LinkInfo>();

/**
 * Cached answers that may be out of date, each with the stale pass that marked
 * it. A stale answer is still DRAWN — the ring and the mark stay where they
 * are while the lookup is out, so nothing beside them moves — and the next
 * lookup asks for it again. A lookup clears only the marks made before it
 * set off: a change that lands while it is in flight is asked about again.
 */
const stale = new Map<string, number>();
let stalePass = 0;

/** URLs a lookup is out for right now, each pointing at the round that will
 *  answer it. Emptied as each round settles — see `fetchLinkInfos`. */
const inFlight = new Map<string, Promise<boolean>>();

/** The cached title for a URL: a string when known, null when the server said
 *  "not resolvable", undefined when never asked. */
export function cachedLinkTitle(url: string): string | null | undefined {
  return cache.has(url) ? (cache.get(url)?.title ?? null) : undefined;
}

/** The cached status for a URL — same undefined/null contract as the title. */
export function cachedLinkStatus(url: string): string | null | undefined {
  return cache.has(url) ? (cache.get(url)?.status ?? null) : undefined;
}

/** Whether the URL's row is a plan-held draft. False covers both "not held"
 *  and "never asked" — the chip build keys off `cachedLinkStatus` first. */
export function cachedLinkHeld(url: string): boolean {
  return cache.get(url)?.held === true;
}

/** Whether the board draws the URL's row as blocked. False covers "never asked". */
export function cachedLinkBlocked(url: string): boolean {
  return cache.get(url)?.blocked === true;
}

/** Whether the URL's target has a review item waiting on the reader. */
export function cachedLinkNeedsReview(url: string): boolean {
  return cache.get(url)?.needsReview === true;
}

/** Whether the cached answer for this URL is waiting to be asked again. */
export function isLinkInfoStale(url: string): boolean {
  return stale.has(url);
}

/** Seed the cache (tests, or a caller that already holds the answer). */
export function primeLinkTitle(
  url: string,
  title: string | null,
  status: string | null = null,
  held = false,
  blocked = false,
  needsReview = false,
): void {
  cache.set(url, { title, status, held, blocked, needsReview });
  stale.delete(url);
}

export function _resetLinkTitlesForTest(): void {
  cache.clear();
  inFlight.clear();
  stale.clear();
  lastHydration = Number.NEGATIVE_INFINITY;
  scheduled = false;
}

/** Chip words, mirroring board-model's STATUS_LABEL — copied rather than
 *  imported so the doc page's renderer does not pull the board module in.
 *  An unknown status renders as its raw string: not nice, but TRUE. */
const STATUS_CHIP_LABEL: Record<string, string> = {
  triage: 'Triage',
  todo: 'To do',
  'in-progress': 'In progress',
  done: 'Done',
};

export function statusChipLabel(status: string): string {
  return STATUS_CHIP_LABEL[status] ?? status;
}

/** The chip element, shared by DOM hydration and the editor decoration. A
 *  held draft's chip says what the row IS — "Draft" — not the technical
 *  status the hold happens to park it in.
 *
 *  The chip is a bare word next to a link — "To do" — and a screen reader
 *  reaching it after the link text gets that word with nothing to attach it
 *  to. Sighted readers get the relationship from the pill's shape and the gap;
 *  the label is how that reaches everyone else. */
export function statusChipEl(status: string, held = false): HTMLSpanElement {
  const chip = document.createElement('span');
  chip.className = held ? 'ws-status-chip ws-chip-draft' : `ws-status-chip ws-chip-${status}`;
  const words = held ? 'Draft' : statusChipLabel(status);
  chip.textContent = words;
  chip.setAttribute('aria-label', `Task: ${words}`);
  return chip;
}

/**
 * The board row's own status mark — `.board-status-mark` with its
 * `-<status>` modifier, the ring `board-island.tsx` draws on every task row —
 * for a surface that wants a link to read like the board rather than carry
 * the word pill. The lead chat is that surface: its links sit in a shadow
 * root no page stylesheet reaches, so it ships the mark's rules beside it
 * (`STATUS_MARK_STYLES`, `lead-chat/lead-chat-styles.ts`). The mark goes
 * BEFORE the link's words, where the row puts it.
 *
 * A held draft keeps its status's ring, as its board row does; a blocked
 * row wears the barred ring, as its row does. The words the ring stands for
 * are its label, because a ring has no text of its own.
 */
export function statusMarkEl(status: string, held = false, blocked = false): HTMLSpanElement {
  const mark = document.createElement('span');
  mark.className = `board-status-mark board-status-mark-${blocked ? 'blocked' : status}`;
  const words = held ? 'Draft' : statusMarkWords(status, blocked);
  mark.setAttribute('role', 'img');
  mark.setAttribute('aria-label', `Task: ${words}`);
  mark.title = words;
  return mark;
}

/** What a ring says aloud: the status, and "blocked" when the row waits. */
export function statusMarkWords(status: string, blocked: boolean): string {
  return blocked ? `${statusChipLabel(status)}, blocked` : statusChipLabel(status);
}

/** What the needs-review mark says aloud and on hover. */
export const REVIEW_MARK_WORDS = 'Waiting on your review';

/**
 * The needs-review mark: one small steady dot after the link's words, in the
 * accent the Home queue marks its current row with. Separate from the status
 * (pill or ring) on purpose — a task can be to do AND waiting on the reader,
 * and the two facts must not share one element.
 */
export function reviewMarkEl(): HTMLSpanElement {
  const mark = document.createElement('span');
  mark.className = 'ws-review-mark';
  mark.setAttribute('role', 'img');
  mark.setAttribute('aria-label', REVIEW_MARK_WORDS);
  mark.title = REVIEW_MARK_WORDS;
  return mark;
}

/** The query parameter a needs-review task link opens its task with, so the
 *  panel lands on the open items (`reviewFocusOf`, board-url.ts). */
export const REVIEW_FOCUS_PARAM = 'focus';

/**
 * Where following `href` should land. A task link whose task is waiting on
 * the reader opens the task AT its open review items; every other link opens
 * where it points. The stored link is never rewritten — this is computed per
 * click or per draw from the cache.
 */
export function reviewLandingHref(href: string): string {
  const lands = cachedLinkNeedsReview(href) && parseWorkspaceLink(href)?.kind === 'task';
  return lands ? withReviewFocus(href, true) : href;
}

/** `href` with the landing parameter added or taken off, in the form it was
 *  written: an absolute link stays absolute and a relative one relative. */
function withReviewFocus(href: string, on: boolean): string {
  try {
    const u = new URL(href, 'http://placeholder.invalid');
    if (on === (u.searchParams.get(REVIEW_FOCUS_PARAM) === 'review')) return href;
    if (on) u.searchParams.set(REVIEW_FOCUS_PARAM, 'review');
    else u.searchParams.delete(REVIEW_FOCUS_PARAM);
    return /^https?:\/\//i.test(href.trim()) ? u.toString() : `${u.pathname}${u.search}${u.hash}`;
  } catch {
    return href;
  }
}

/** How a link shows its task's status: the word pill after the words, or
 *  the board's ring before them. */
export type LinkStatusStyle = 'chip' | 'mark';

/** How many URLs one lookup carries — mirrors the route's own cap. */
const BATCH_LIMIT = 100;

/**
 * Resolve every pending workspace link under `root` and write titles into the
 * DOM. Batched: one request per call, however many anchors. Safe to call with
 * nothing pending (no request is made).
 */
/** The one slice of `fetch` the lookup uses — narrow so tests stub it flat. */
export type LinkTitleFetcher = (path: string, init?: RequestInit) => Promise<Response>;

/**
 * Ask the server about `urls` (uncached ones only) and fill the cache.
 * Returns whether anything new landed. Shared by the DOM hydration below and
 * the doc editor's chip decorations (`task-link-chips.ts`), which has no
 * `data-ws-link` anchors to walk.
 */
export async function fetchLinkInfos(
  urls: readonly string[],
  fetcher: LinkTitleFetcher = fetch,
): Promise<boolean> {
  const wanted = [...new Set(urls.filter((u) => u && (!cache.has(u) || stale.has(u))))];
  // A URL already out for lookup is JOINED, not asked again. The cache only
  // fills when a response lands, so two hydration passes inside one round
  // trip both read `cache.has(u) === false` and both posted the identical
  // list — measured at 2 of 2, sometimes 3, per board open on staging. This
  // is a shared read, not a longer-lived cache: the entry is dropped the
  // moment the round settles, so the next pass asks the server again.
  const joined = new Set<Promise<boolean>>();
  const toAsk: string[] = [];
  for (const u of wanted) {
    const round = inFlight.get(u);
    if (round) joined.add(round);
    else toAsk.push(u);
  }
  const own = toAsk.length > 0 ? startLookup(toAsk, fetcher) : null;
  const rounds = await Promise.all([...joined, ...(own ? [own] : [])]);
  return rounds.some(Boolean);
}

/** Register `urls` as out for lookup, ask, and release them however it ends.
 *  `finally` rather than a success path: a throw that left them registered
 *  would wedge every later pass onto a promise that already settled. */
function startLookup(urls: readonly string[], fetcher: LinkTitleFetcher): Promise<boolean> {
  const pass = stalePass;
  const round = (async () => {
    try {
      return await askServer(urls, fetcher, pass);
    } finally {
      for (const u of urls) inFlight.delete(u);
    }
  })();
  for (const u of urls) inFlight.set(u, round);
  return round;
}

async function askServer(
  urls: readonly string[],
  fetcher: LinkTitleFetcher,
  pass: number,
): Promise<boolean> {
  let landed = false;
  // Every uncached URL gets asked, one route-sized batch at a time — a page
  // with more links than one batch must not leave the tail raw forever.
  for (let i = 0; i < urls.length; i += BATCH_LIMIT) {
    const chunk = urls.slice(i, i + BATCH_LIMIT);
    try {
      const res = await fetcher(api('links:titles'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ urls: chunk }),
      });
      if (!res.ok) break; // leave the rest pending — a later render retries
      const data = (await res.json()) as {
        titles?: Record<string, string | null>;
        statuses?: Record<string, string>;
        planHeld?: Record<string, boolean>;
        blocked?: Record<string, boolean>;
        needsReview?: Record<string, boolean>;
      };
      for (const u of chunk) {
        cache.set(u, {
          title: data.titles?.[u] ?? null,
          status: data.statuses?.[u] ?? null,
          held: data.planHeld?.[u] === true,
          blocked: data.blocked?.[u] === true,
          needsReview: data.needsReview?.[u] === true,
        });
        if ((stale.get(u) ?? Number.POSITIVE_INFINITY) <= pass) stale.delete(u);
      }
      landed = true;
    } catch {
      break; // network failure: raw URLs stay visible, retry later
    }
  }
  return landed;
}

/** `style` picks how each link shows its status: the word pill by default,
 *  the board's ring (`statusMarkEl`) where the caller asks for it. */
export async function hydrateLinkTitles(
  root: ParentNode,
  fetcher: LinkTitleFetcher = fetch,
  style: LinkStatusStyle = 'chip',
): Promise<void> {
  const anchors = [...root.querySelectorAll<HTMLAnchorElement>('a[data-ws-link][data-ws-pending]')];
  if (anchors.length === 0) return;
  await fetchLinkInfos(
    anchors.map((a) => a.getAttribute('data-ws-link') ?? ''),
    fetcher,
  );
  for (const a of anchors) {
    const url = a.getAttribute('data-ws-link') ?? '';
    const info = cache.get(url);
    if (info === undefined) continue; // not in this batch (over the cap)
    // textContent, never innerHTML — the title is server data, not markup.
    // A custom label (`data-ws-custom`) is the author's text and stays.
    if (info.title && !a.hasAttribute('data-ws-custom')) a.textContent = info.title;
    for (const old of a.querySelectorAll('.ws-status-chip, .board-status-mark, .ws-review-mark'))
      old.remove();
    if (info.status && style === 'mark')
      a.prepend(statusMarkEl(info.status, info.held, info.blocked));
    else if (info.status) a.append(statusChipEl(info.status, info.held));
    if (info.needsReview) a.append(reviewMarkEl());
    // The anchor's own href, which may be written differently from its
    // lookup key: only the landing parameter is added or taken off.
    const href = a.getAttribute('href');
    if (href !== null) {
      const lands = info.needsReview === true && parseWorkspaceLink(url)?.kind === 'task';
      const next = withReviewFocus(href, lands);
      if (next !== href) a.setAttribute('href', next);
    }
    a.removeAttribute('data-ws-pending');
  }
}

let scheduled = false;
/** The least time between two document-wide hydration passes. */
const HYDRATION_GAP_MS = 1000;
let lastHydration = Number.NEGATIVE_INFINITY;

/**
 * Ask for a document-wide hydration pass on the next macrotask. Called by the
 * renderer whenever it emits a pending link; debounced so a burst of renders
 * (a thread list, a board of cards) costs one request. A macrotask rather
 * than a microtask so the caller's `innerHTML =` assignment has landed.
 */
export function scheduleLinkTitleHydration(paced = false): void {
  if (scheduled || typeof document === 'undefined') return;
  scheduled = true;
  // An event's pass runs at most once a second: every review event marks the
  // cache stale, and an agent fleet sent 1.4-5.5 of these POSTs a second to a
  // phone on Home. A render's pass for new links is not held.
  const wait = paced ? Math.max(0, lastHydration + HYDRATION_GAP_MS - Date.now()) : 0;
  setTimeout(() => {
    scheduled = false;
    if (paced) lastHydration = Date.now();
    void hydrateLinkTitles(document);
  }, wait);
}

/**
 * Mark cached answers stale and the anchors drawn from them pending, so the
 * next hydration pass asks again while the old answer stays drawn. `which`
 * picks the answers a change can move: `status` the task and goal rows (a
 * transition), `review` everything that can be waiting on a person — those
 * rows and every doc, mock and whiteboard (an item filed, answered or taken
 * back). Whole-cache by kind on purpose: an event does not say which URL its
 * target was pasted under, and the refetch is one debounced batch.
 */
function staleLinks(root: ParentNode | null, which: 'status' | 'review'): void {
  const staleUrls = new Set<string>();
  stalePass += 1;
  for (const [url, info] of cache) {
    const kind = parseWorkspaceLink(url)?.kind;
    const moves =
      info.status !== null ||
      (which === 'review' && (kind === 'doc' || kind === 'mockup' || kind === 'whiteboard'));
    if (!moves) continue;
    staleUrls.add(url);
    stale.set(url, stalePass);
    // A lookup already out for it set off before this change: ask anew.
    inFlight.delete(url);
  }
  if (staleUrls.size === 0) return;
  const scope = root ?? (typeof document === 'undefined' ? null : document);
  if (!scope) return;
  for (const a of scope.querySelectorAll<HTMLAnchorElement>('a[data-ws-link]')) {
    if (staleUrls.has(a.getAttribute('data-ws-link') ?? '')) a.setAttribute('data-ws-pending', '');
  }
  scheduleLinkTitleHydration(true);
}

/**
 * A task somewhere changed status: every cached status is asked again, and
 * the chipped anchors are marked pending so the next pass redraws them. Wired
 * to the board's `task.transitioned` SSE event — the chip's freshness rides
 * the same push every other REST-fed region refreshes on.
 */
export function staleTaskLinkStatuses(root: ParentNode | null = null): void {
  staleLinks(root, 'status');
}

/**
 * Something that waits on a person changed: every task, goal, doc and mock
 * link is asked again, so its needs-review mark follows. Wired to
 * `LINK_REVIEW_EVENTS`.
 */
export function staleLinkReviewMarks(root: ParentNode | null = null): void {
  staleLinks(root, 'review');
}

/**
 * The board-stream events after which a link's needs-review mark may be
 * wrong: an item filed, revised, answered, asked back on or taken back, on a
 * ticket (`review_item.*`, `decision.*`) or on a thread (`thread.*`, which
 * reaches the board's stream for every doc filed on it), and a row finished,
 * archived or restored. `review_item.answered` is not here: it never reaches
 * a stream (`ANALYTICS_ONLY_EVENTS`), and `decision.answered` is the frame
 * every ticket answer emits beside it.
 */
export const LINK_REVIEW_EVENTS = [
  'review_item.added',
  'review_item.revised',
  'review_item.withdrawn',
  'decision.answered',
  'decision.partly_answered',
  'decision.answer_withdrawn',
  'decision.info_requested',
  'thread.created',
  'thread.replied',
  'thread.resolved',
  'thread.reopened',
  'task.transitioned',
  'task.archived',
  'task.restored',
] as const;
