/**
 * The Home "For Your Review" pane, as the first real Preact island — the
 * vanilla `renderHomeReview` rebuilt on the framework scaffold (island-probe
 * proved the contract; this is the first pane to ride it).
 *
 * The read at the top of Home: what is waiting on you, in priority order,
 * across every surface this workspace has. This replaced a decisions-only
 * strip, then moved from the board to Home; the board keeps only a one-line
 * banner (`renderReviewBanner`). Urgency is still DERIVED, never declared:
 * "blocking work now" is the same fact as "something depends on it", which
 * `after` / `afterEnforce` already record.
 *
 * The bridge is one-directional: the vanilla loader keeps owning the fetch
 * and writes what it fetched into `homeReviewData`; the island renders from
 * that signal and calls back through the same handlers the vanilla renderer
 * took. No fetches, no subscriptions of its own — and because the loaders
 * schedule their repaints through the repaint-guard, a background event's
 * signal write still waits for the reader's finger the way every other
 * repaint does.
 *
 * Rows are keyed on `ReviewItem.key`, which is stable across re-fetches — so
 * an update that changes one row leaves every other row's DOM node IDENTICAL,
 * which is the property this migration exists for (focus survives, and later
 * panes can hold anchors and editor mounts through a repaint).
 */
import { HELD_ROW_THREAD } from '@claude-workspaces/core';
import { blocksLine } from '@claude-workspaces/core/review-blocks';
import { signal } from '@preact/signals';
import { Fragment, render } from 'preact';
import {
  type ReviewItem,
  type ReviewKind,
  type ReviewQueue,
  askedMeta,
  decidedMetaLine,
  reviewRowTitle,
  reviewShapeBadge,
} from './board-review-model.ts';
import { type ForYouRow, forYouRowKey } from './for-you-rows.ts';
import type { RecentAnswer } from './recent-answers.ts';

export interface ReviewStripHandlers {
  /** Open this one in the queue itself — the card that carries the ask and the
   *  box to answer it, aimed at this row. What a LIVE row does when tapped.
   *
   *  Tapping used to call `onOpen` and leave Home for the underlying task or
   *  doc, which is the opposite of what the row is for: the reader came to the
   *  queue to work the queue, and every tap ejected them from it. Going to the
   *  resource is still offered — from inside the opened card, as a second,
   *  deliberate tap. */
  onReview: (item: ReviewItem, index: number) => void;
  /** Jump straight to where this one gets answered — the decision's panel,
   *  the task's discussion at that thread, the doc anchored on that comment.
   *  "Exactly the place", not the containing surface.
   *
   *  Now reached from the card's own pointer out, and from a SETTLED row —
   *  which has left the queue, so there is no card left to open it in. */
  onOpen: (item: ReviewItem) => void;
  /** Go to the thread a REVISED item's question lives on — the reader's
   *  question and the owner's reply, where they were written. Offered on the
   *  row itself, beside the tap that opens the card. */
  onOpenThread: (item: ReviewItem) => void;
  /** Go through all of them, one at a time. */
  onWalkthrough: () => void;
  /** Take back one of the reader's recent answers; the item reopens on the
   *  queue above. Resolves to whether it landed. */
  onUndoAnswer?: (answer: RecentAnswer) => Promise<boolean>;
  /** Open a tag or reply row's thread, and record that this reader has. */
  onOpenForYou?: (row: ForYouRow) => void;
  /** The addresses a Cmd/Ctrl, Shift or middle click on a row opens in a new
   *  tab (`new-tab-click.ts`): a live row's card, where `onOpen` goes, and
   *  where a tag or reply row's thread is. Null or absent, the row opens in
   *  place whatever the click. */
  reviewHref?: (item: ReviewItem) => string | null;
  openHref?: (item: ReviewItem) => string | null;
  forYouHref?: (row: ForYouRow) => string | null;
}

/** What each kind is, for the row's hover title. The card's own badge comes
 *  from `reviewBadge`, which is the mockup's two-tone vocabulary; this is the
 *  longer wording a tooltip can afford. */
const REVIEW_KIND_LABEL: Record<ReviewKind, string> = {
  decision: 'Decision',
  'task-thread': 'Task comment',
  'goal-thread': 'Goal comment',
  'doc-thread': 'Doc comment',
  'task-review': 'Review item on a task',
};

export interface HomeReviewData {
  queue: ReviewQueue;
  /** What this sitting already cleared. Only rows that have actually LEFT the
   *  queue render as done — an item still present (a replied thread the next
   *  refresh hasn't dropped yet) stays a live row. */
  settled: ReviewItem[];
  /** The reader's own answers from the last day — the "Answered" fold. */
  answered?: RecentAnswer[];
  /** Tags and replies for this reader, after the asks (`for-you-rows.ts`). */
  forYou?: ForYouRow[];
  now: number;
}

/** The one write target the vanilla side has. Module-level, like the probe's
 *  `probeCount`: the loaders write it, the island subscribes by reading it. */
export const homeReviewData = signal<HomeReviewData>({
  queue: { items: [], total: 0, blocking: 0 },
  settled: [],
  answered: [],
  now: 0,
});

function ReviewRow(props: {
  item: ReviewItem;
  index: number;
  now: number;
  handlers: ReviewStripHandlers;
}) {
  const { item, index, now, handlers } = props;
  const rev = item.revision;
  /**
   * SECRET, and only secret, is marked on the row.
   *
   * A reader on Home could not tell this one from a question until the card
   * was open, and it is the one shape whose answer is not words: it wants
   * values, it can only be handed over from the machine the board runs on,
   * and a member cannot answer it at all (UX review, 2026-09-12). Every other
   * shape is what the queue is already full of, so marking them all would put
   * a chip on every row and tell the reader nothing they act on.
   */
  const mark = item.review?.shape === 'secret' ? reviewShapeBadge('secret') : undefined;
  /** What this ask is holding up, and the goal that work serves, when the
   *  asker said it is idle until the answer (`review-blocks.ts`). */
  const stops = blocksLine(item.review, item.stopsGoal);
  const className = `board-review-row board-review-${item.kind}${index === 0 ? ' board-review-row-current' : ''}${rev ? ' board-review-row-revised' : ''}`;
  const title = `${REVIEW_KIND_LABEL[item.kind]}: ${item.title}${item.ask ? ` — ${item.ask}` : ''}${item.why ? ` · ${item.why}` : ''}`;
  // Into the queue's own card at this row, not out to the task or the doc.
  // The index rides along so the card opens where the reader was pointing;
  // the card re-resolves it by key on every repaint from there.
  // Except a doc's held-comments row: there is nothing to answer in the card,
  // so it opens the doc, where the comments are read and released.
  const held = item.thread?.threadId === HELD_ROW_THREAD;
  const open = (): void => (held ? handlers.onOpen(item) : handlers.onReview(item, index));
  const href = (held ? handlers.openHref?.(item) : handlers.reviewHref?.(item)) ?? undefined;
  const inner = (
    <Fragment>
      {/* The owner revised this after the reader asked on it: marked, with
          the reader's own question under the title so "what did I ask?" is
          answered on the row. */}
      {rev && <span class="board-walk-k board-walk-k-revised board-review-row-badge">Revised</span>}
      {mark && (
        <span class={`board-walk-k board-walk-k-${mark.tone} board-review-row-badge`}>
          {mark.label}
        </span>
      )}
      {stops !== undefined && <span class="board-review-row-stops">{stops}</span>}
      <span class="board-review-row-title">{reviewRowTitle(item)}</span>
      {rev?.question !== undefined && (
        <span class="board-review-row-quote">{`You asked: “${rev.question}”`}</span>
      )}
      {/* The asked-by meta, in the same spelling the card head uses — one
          clock, one sentence, so the row and the card it opens can never
          disagree. Everything the author wrote lives in the card's one body
          (approved design); the row is title + meta and nothing else. */}
      <span class="board-review-row-sub">{askedMeta(item, now)}</span>
    </Fragment>
  );
  if (!rev) {
    return (
      <button type="button" class={className} title={title} data-href={href} onClick={open}>
        {inner}
      </button>
    );
  }
  // A revised row carries a second control — the way to the thread — and a
  // button may not hold a button, so this row is a div acting as one: same
  // class, same tap, Enter and Space, and the link stops the tap from also
  // opening the card.
  return (
    // biome-ignore lint/a11y/useSemanticElements: a <button> may not contain the See-thread <button>; the div carries the role, the tab stop and the keys a button has.
    <div
      role="button"
      tabIndex={0}
      class={className}
      title={title}
      data-href={href}
      onClick={open}
      onKeyDown={(ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          open();
        }
      }}
    >
      {inner}
      {rev.threadId !== undefined && (
        <button
          type="button"
          class="board-review-thread-link"
          onClick={(ev) => {
            ev.stopPropagation();
            handlers.onOpenThread(item);
          }}
        >
          See thread ↗
        </button>
      )}
    </div>
  );
}

/**
 * A tag or a reply: the same row anatomy as an ask (one list, no section
 * header between them, approved mock), titled with the comment's words and
 * signed with who wrote them. Tapping it opens the thread where it was
 * written — that is where a tag is answered — and marks it opened.
 */
function ForYouItem(props: { row: ForYouRow; now: number; handlers: ReviewStripHandlers }) {
  const { row, now, handlers } = props;
  const verb =
    row.kind === 'reply' || row.followUp ? 'replied' : row.team ? 'tagged @all' : 'tagged you';
  return (
    <button
      type="button"
      class={`board-review-row board-review-for-you board-review-for-you-${row.kind}`}
      data-for-you={row.kind}
      data-for-you-key={forYouRowKey(row)}
      data-href={handlers.forYouHref?.(row) ?? undefined}
      title={`${row.where}: ${row.text}`}
      onClick={() => handlers.onOpenForYou?.(row)}
    >
      <span class="board-review-row-title">{row.text}</span>
      <span class="board-review-row-sub">{`${row.by} ${verb} · ${row.where} · ${timeAgoLong(row.at, now)}`}</span>
    </button>
  );
}

function timeAgoLong(at: number, now: number): string {
  const m = Math.max(0, Math.round((now - at) / 60_000));
  if (m < 1) return 'just now';
  if (m < 60) return `${m} minute${m === 1 ? '' : 's'} ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} hour${h === 1 ? '' : 's'} ago`;
  const d = Math.round(h / 24);
  return `${d} day${d === 1 ? '' : 's'} ago`;
}

/** What this sitting already cleared: kept in the stack as struck-through
 *  rows, same anatomy as the live ones (mockup: answered items stay put). */
function SettledRow(props: { item: ReviewItem; now: number; handlers: ReviewStripHandlers }) {
  const { item, now, handlers } = props;
  return (
    <button
      type="button"
      class="board-review-row board-review-row-done"
      title={`Done this sitting: ${item.title}`}
      data-href={handlers.openHref?.(item) ?? undefined}
      // Still a way back to the thing that was just answered — the row is the
      // only pointer left once the queue dropped it.
      onClick={() => handlers.onOpen(item)}
    >
      <span class="board-review-row-title">{reviewRowTitle(item)}</span>
      <span class="board-review-row-sub">{`${askedMeta(item, now)} · answered this sitting`}</span>
    </button>
  );
}

/**
 * The way back to an answer given by mistake: the reader's answers from the
 * last day, folded shut under the queue so it costs one quiet line until it
 * is wanted. Undo reopens the item, which then reappears in the queue above.
 */
function AnsweredFold(props: {
  answered: RecentAnswer[];
  now: number;
  handlers: ReviewStripHandlers;
}) {
  const { answered, now, handlers } = props;
  const undo = handlers.onUndoAnswer;
  if (answered.length === 0 || !undo) return null;
  return (
    <details class="board-home-answered">
      <summary class="board-home-answered-head">{`Answered in the last day (${answered.length})`}</summary>
      {answered.map((a) => (
        <div key={`answered:${a.key}`} class="board-home-answered-row">
          <span class="board-home-answered-text">
            <span class="board-review-row-title">{a.headline}</span>
            <span class="board-review-row-sub">
              {`“${a.answer.length > 60 ? `${a.answer.slice(0, 59)}…` : a.answer}” · ${decidedMetaLine(a.by, a.by, a.ts, now, false)}`}
            </span>
          </span>
          <button
            type="button"
            class="board-btn board-home-answered-undo"
            onClick={() => void undo(a)}
          >
            Undo
          </button>
        </div>
      ))}
    </details>
  );
}

function HomeReview(props: { handlers: ReviewStripHandlers }) {
  const { queue, settled, answered, forYou = [], now } = homeReviewData.value;
  // Settled rows stay in the stack marked done (approved design): an answered
  // item vanishing outright reads as the page losing things.
  const live = new Set(queue.items.map((i) => i.key));
  const done = settled.filter((s) => !live.has(s.key));
  return (
    <section class="board-home-review-card">
      <div class="board-home-review-head">
        <h2 class="board-home-heading">For Your Review</h2>
        {/* The walkthrough entry: the mockup's dark "Review All", top-right of
            the section head. Only offered when there is something to walk
            through. */}
        {queue.total > 0 && (
          <button
            type="button"
            class="board-btn board-btn-ink board-review-go"
            aria-label="Go through these one at a time"
            onClick={() => props.handlers.onWalkthrough()}
          >
            Review All
          </button>
        )}
      </div>
      {queue.total === 0 && forYou.length === 0 && (
        <p class="board-home-quiet">Nothing is waiting for your review right now.</p>
      )}
      {/* The mockup's row anatomy, exactly: a ranked vertical list, hairlines
          between rows, the QUESTION as the row title, the asked-by meta as
          the subline, the top row highlighted because it is the one Review
          All opens on. Keyed on `ReviewItem.key` — stable across re-fetches —
          so an unchanged row keeps its node across a signal update. */}
      {queue.items.map((item, i) => (
        <ReviewRow key={item.key} item={item} index={i} now={now} handlers={props.handlers} />
      ))}
      {/* Tags, then replies, straight after the asks: one list (approved
          mock), each row its own button. */}
      {forYou.map((row) => (
        <ForYouItem key={forYouRowKey(row)} row={row} now={now} handlers={props.handlers} />
      ))}
      {done.map((item) => (
        <SettledRow key={`done:${item.key}`} item={item} now={now} handlers={props.handlers} />
      ))}
      <AnsweredFold answered={answered ?? []} now={now} handlers={props.handlers} />
    </section>
  );
}

/**
 * Mounts the pane into a wrapper it appends to `host` (`#board-home-review`);
 * returns the disposer. The island contract, exactly as the probe proved it:
 * the wrapper — not the host — is Preact's container, disposal is
 * render(null, el), and no vanilla code may replaceChildren/innerHTML a
 * container holding the live island. Handlers are bound once at mount — they
 * are stable closures over app state, same as the vanilla call site's.
 */
export function mountHomeReviewIsland(
  host: HTMLElement,
  handlers: ReviewStripHandlers,
): () => void {
  const el = document.createElement('div');
  el.setAttribute('data-preact-island', 'home-review');
  host.appendChild(el);
  render(<HomeReview handlers={handlers} />, el);
  return () => {
    render(null, el);
    el.remove();
  };
}
