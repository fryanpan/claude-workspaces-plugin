import type { ElementAnchor } from '@claude-workspaces/core';
import { draftKey, writeDraft } from './draft-store.ts';
import { screenBox } from './widget-screen.ts';
import type { FeedbackWidgetEl } from './widget.ts';

/**
 * Where the comment card stands — round 3's margin layout, on a page the
 * widget does not own.
 *
 * The mock builds its composer INTO a comment margin, at the height its
 * comment will take, joined to the element by a faint line. A host page has no
 * margin to build into and the widget may not make one (it must not move the
 * host's layout), so the card is fixed to the right edge of the viewport and
 * follows its element there: level with it while the element stops short of
 * that edge, and just below it — or above, when below has no room — when the
 * element reaches into it. Covering the element being commented on is the one
 * placement it never chooses; only an element too tall for the card to fit
 * above or below it gets covered, because then nothing on screen is clear.
 *
 * Asked again every frame from the widget's rAF loop, so the card and its
 * line keep up with a scroll, a resize, or a page that moves its own layout.
 */

/** The element each card is about. Off-DOM, like the picker's outline
 *  bookkeeping, so nothing is written onto the host page's elements. */
export const cardTarget = new WeakMap<Element, HTMLElement>();

/** The anchor each composer will post with. */
export const cardAnchor = new WeakMap<Element, ElementAnchor>();

/** The one composer on screen, whatever state its send is in. */
export const openComposer = (el: FeedbackWidgetEl): HTMLElement | null =>
  el.shadow.querySelector('.composer');

export const field = (c: Element): HTMLTextAreaElement =>
  c.querySelector('textarea') as HTMLTextAreaElement;

/** A comment as it waits out a reload (`draft-store.ts`): its words, its
 *  anchor, and whether its composer was open. One per page — the latest. */
export interface CommentDraft {
  t: string;
  a: ElementAnchor;
  o: boolean;
}

/** Write down the words a reload would lose: the open composer's, or with
 *  none there, the last one put down. One on its way holds no draft, so a
 *  reload mid-post cannot bring the comment back to be posted twice. Run
 *  again whenever a composer's words or state change. */
export function saveDraft(el: FeedbackWidgetEl): void {
  const open = openComposer(el);
  let d: CommentDraft | null = null;
  for (const c of open ? [...el.kept, open] : el.kept) {
    const t = field(c).value;
    const a = cardAnchor.get(c);
    if (t && a && c.dataset.sent !== '') d = { t, a, o: c === open || c.dataset.sent === 'back' };
  }
  writeDraft(draftKey('comment', el.opts.docId), d);
}

/**
 * The width at or below which the prompt and the composer are a panel along
 * the bottom rather than a pill and a card.
 *
 * A layout question, not a device one: it asks whether there is room for a
 * 280px card beside the thing being commented on. (Width cannot identify a
 * device — zoom moves it — which is why nothing here concludes anything about
 * the reader from it.)
 */
const PHONE_MAX = 1100;
export function isPhoneFace(): boolean {
  return innerWidth <= PHONE_MAX;
}

/**
 * Where a thread's pin stands across: over the element's top right corner, or
 * just past its words when they end well short of that — a heading's pin sits
 * after the heading, not in the far corner of the page.
 */
export function pinX(el: Element, r: DOMRect): number {
  const range = document.createRange();
  range.selectNodeContents(el);
  const words = range.getBoundingClientRect?.();
  return words?.width && r.right - words.right > 40 ? words.right + 14 : r.right - 6;
}

/** Must match `.composer` width in `styles.ts`. */
const CARD_W = 280;
const GAP = 12;
/** A card whose element has left the page stands here. */
const REST_Y = 72;

export function placeCards(w: FeedbackWidgetEl): void {
  const c = openComposer(w);
  if (!c) return;
  // Which face is asked every time: turning an iPad crosses the line, and the
  // composer changes face with the words in it.
  const quick = isPhoneFace();
  c.classList.toggle('quick', quick);
  field(c).rows = quick ? 1 : 3;
  if (quick) {
    c.style.cssText = '';
    return;
  }
  // The part of the page actually on screen: above an iPad's keyboard, and
  // inside a pinch-zoom, on both axes, in a mock's frame too. The window's
  // size knows about none of them.
  const vv = screenBox();
  const screenTop = (vv?.offsetTop ?? 0) + 8;
  const screenBot = (vv ? vv.offsetTop + vv.height : innerHeight) - 8;
  const x = (vv ? vv.offsetLeft + vv.width : innerWidth) - 16 - CARD_W;
  let top = screenTop;
  let bot = screenBot;
  // The widget's buttons in the card's column — the FAB, the mic, the
  // prompt's Cancel — stay uncovered: the card's room ends where they start.
  for (const o of w.shadow.querySelectorAll('.fab, .fab-list, .fab-mic, .picker-banner')) {
    const b = o.getBoundingClientRect();
    if (b.width && b.right > x && b.left < x + CARD_W) {
      if (b.top > (top + bot) / 2) bot = Math.min(bot, b.top - 8);
      else top = Math.max(top, b.bottom + 8);
    }
  }
  const h = c.offsetHeight;
  const t = cardTarget.get(c);
  const r = t?.isConnected ? t.getBoundingClientRect() : null;
  const beside = !r || r.right + GAP <= x;
  let y = !r
    ? REST_Y
    : beside
      ? r.top
      : r.bottom + GAP + h <= bot || r.top - GAP - h < top
        ? r.bottom + GAP
        : r.top - GAP - h;
  y = Math.max(top, Math.min(y, bot - h));
  c.style.left = `${x}px`;
  c.style.top = `${y}px`;
  let line = '';
  if (r) {
    // The line leaves the element's own edge — a dot on it, so it lands ON
    // the thing — and meets the card on the side that faces it. That edge is
    // held to the screen: an element taller than it, or scrolled partly off
    // it, sent the line out past its edge. The screen, not the card's room:
    // held there, the dot for an element below the FAB's top sat above it.
    const ex = Math.max(
      (vv?.offsetLeft ?? 0) + 8,
      Math.min(beside ? r.right + 4 : Math.min(Math.max(x + 24, r.left), r.right), x + CARD_W + 8),
    );
    const ey = Math.max(
      screenTop,
      Math.min(beside ? r.top + 10 : y > r.top ? r.bottom + 2 : r.top - 2, screenBot),
    );
    const cx = beside ? x : Math.max(ex, x + 12);
    const cy = beside ? y + 12 : y > r.top ? y : y + h;
    line = `<polyline points="${ex},${ey} ${cx},${cy}"/><circle cx="${ex}" cy="${ey}" r="2.5"/>`;
  }
  // Rewritten only when a point moved: this runs every frame.
  const lead = c.querySelector('.leader') as HTMLElement;
  if (lead.dataset.p !== line) {
    lead.dataset.p = line;
    lead.innerHTML = `<svg>${line}</svg>`;
  }
}
