import { type ElementAnchor, escapeHtml as escape } from '@claude-workspaces/core';
// Anchor leaves, not the `anchors` namespace — see widget-threads.ts.
import { hasContext } from '@claude-workspaces/core/anchor/context';
import { createAnchor } from '@claude-workspaces/core/anchor/element';
import { sendOnEnter } from '@claude-workspaces/core/send-key';
import { composerNote, composerSignIn } from './widget-auth.ts';
import {
  cardAnchor,
  cardTarget,
  drafts,
  dropDraft,
  isPhoneFace,
  keepDraft,
  openComposer,
  placeCards,
  saveDraft,
} from './widget-card.ts';
import type { FeedbackWidgetEl } from './widget.ts';

/**
 * Feedback mode and the composer — arming the picker, deciding what a tap
 * landed on, and putting a comment box beside it.
 *
 * Split out of `widget.ts` unchanged, as the second extraction of B7. The
 * private methods become functions taking the element first; the element
 * still holds the mode state, so the shipped bundle behaves identically.
 *
 * `TAG` and `IGNORE_ATTR` live here rather than in the parent because the
 * two predicates that read them — "did this tap land on our own chrome"
 * (`hitTest`) and "did this mutation come from our own chrome"
 * (`isInOwnChrome`) — are the same question, and an extracted file may not
 * import a value from the file that imports it. `widget.ts` imports both
 * names back.
 */
export const TAG = 'claude-feedback-widget';
export const IGNORE_ATTR = 'data-feedback-widget';

// The FAB is a MODE toggle, not a menu: one click arms it, every click on
// the page after that composes a comment, and it stays armed until the FAB
// is clicked again (or Escape with no composer open). Modeled on the
// comment mode in Claude Desktop artifacts — toggle on, click to place a
// bubble, type — because the whole point is fewer clicks per comment.

export function toggleFeedbackMode(el: FeedbackWidgetEl): void {
  if (el.feedbackMode) exitFeedbackMode(el);
  else enterFeedbackMode(el);
}

/** Enter posts, Shift+Enter is a newline — the rule every comment box in
 *  the product keeps (`core/send-key.ts`, which also holds the IME case).
 *  Re-exported rather than wrapped: the widget's bytes are budgeted. */
export { sendOnEnter as submitOnEnter };

export function enterFeedbackMode(el: FeedbackWidgetEl): void {
  if (el.feedbackMode) return;
  el.feedbackMode = true;
  // The speech-bubble cursor rides a body class (see injectLightStyles) so
  // it beats per-element cursor styles the host page declares.
  document.body.classList.add('cfw-feedback-mode');
  // iOS Safari fires `click` reliably only on elements that have
  // `cursor: pointer` (or are a button/anchor). The mode needs to catch
  // taps on arbitrary mockup elements — `<div>`s, custom components,
  // etc. — that DON'T have a clickable cursor style. A window-level click
  // listener silently no-ops on those.
  //
  // Pointer events fix it: `pointerup` fires for mouse, touch, and pen
  // regardless of cursor style. Bonus: `touch-action: manipulation` on the
  // body suppresses the 300ms double-tap-zoom delay on iOS so taps
  // register instantly.
  const prevTouchAction = document.body.style.touchAction;
  document.body.style.touchAction = 'manipulation';
  el.togglePanel(false);
  const fab = el.shadow.querySelector('.fab');
  fab?.setAttribute('aria-pressed', 'true');
  fab?.classList.add('open');

  // The banner names the mode and holds the way out — the cursor alone
  // says "you're in a mode" but not how to leave it. At phone width it is the
  // compact panel along the bottom instead of a pill across the top, where
  // it sat over the page's own title; the tick says a post landed.
  const phone = isPhoneFace();
  const banner = document.createElement('div');
  banner.className = phone ? 'picker-banner quick' : 'picker-banner';
  banner.innerHTML =
    `<span>${phone ? 'Tap' : 'Click'} anything to comment.</span>` +
    '<span class="tick" hidden>Saved</span>' +
    `<button class="picker-cancel">Done${phone ? '' : ' (Esc)'}</button>`;
  el.shadow.appendChild(banner);
  // The faint line from a card to its element (see `widget-card.ts`).
  const lead = document.createElement('div');
  lead.className = 'leader';
  el.shadow.appendChild(lead);
  // Nothing to type into yet, at any width: the banner IS the prompt, and the
  // field opens on the element a click or tap picks. Round 3 rested the mode
  // in a focused composer about the whole page, and the owner's verdict on it
  // (2026-09-11) was "a comment input appears before I've even selected
  // anything. That's wrong."

  const onMove = (ev: PointerEvent) => {
    // Skip hover-highlight on touch — fingers don't "hover," and
    // repainting outlines along a drag is just visual noise.
    if (ev.pointerType === 'touch') return;
    // A composer means its element is chosen. Repainting the hover would take
    // the outline off the element the comment is being written about, which
    // is the one the reader is looking at.
    if (openComposer(el)) return;
    const t = hitTest(ev);
    el.hoverEl = t;
    if (t) setHighlight(el, t);
    else clearHighlight(el);
  };
  const onTap = (ev: PointerEvent) => {
    const t = hitTest(ev);
    // Own chrome (FAB, composer, pins) keeps its normal behavior — a
    // preventDefault here would break the very controls the mode relies on.
    if (!t) return;
    ev.preventDefault();
    ev.stopPropagation();
    // Touch never hovers, so the tap is the only chance to show WHICH
    // element the composer is about.
    el.hoverEl = t;
    setHighlight(el, t);
    openComposerForElement(el, t, ev);
  };
  // A finger's press is followed, AFTER its pointerup, by a compatibility
  // mousedown whose default took focus back off the field the tap had just
  // opened (a mouse's comes first, harmlessly), then by a click: on a link it
  // follows the href off the page, drafts and all, and it is hit-tested where
  // the finger was, by then the phone panel's Cancel. So a press on the page
  // is cancelled at each step; its touchend is what stops a finger's click.
  // Our own chrome is left alone, or its fields could not be focused at all.
  // Cancelling is not enough for the page: a row's handler or a router still
  // hears a cancelled click. Stopped here, in capture on the window, it never
  // reaches the app.
  const onDown = (ev: Event) => {
    const page = !pressIsOurs(ev);
    if (page) ev.stopPropagation();
    if (page || (ev.composedPath()[0] as Element).closest?.('.saved')) ev.preventDefault();
  };
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key !== 'Escape') return;
    // First Escape backs out of the comment being written; the next one
    // exits the mode. Matches every modal-inside-a-mode convention.
    const composer = openComposer(el);
    if (composer) {
      keepDraft(el);
      closeComposer(el, composer);
      return;
    }
    exitFeedbackMode(el);
  };
  banner.querySelector('.picker-cancel')?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    exitFeedbackMode(el);
  });
  // The face is chosen for the width the mode opened at. Turning an iPad to
  // portrait crosses that line, so the mode is opened again on the other
  // face, carrying the draft and the element it is about.
  const onResize = () => {
    if (isPhoneFace() === phone) return;
    const c = openComposer(el);
    const t = c && cardTarget.get(c);
    exitFeedbackMode(el);
    enterFeedbackMode(el);
    if (t) {
      el.hoverEl = t;
      setHighlight(el, t);
      openComposerForElement(el, t);
    }
  };
  const on = [
    ['pointermove', onMove],
    ['pointerup', onTap],
    ['pointerdown', onDown],
    ['touchend', onDown],
    ['click', onDown],
    ['keydown', onKey],
    ['resize', onResize],
  ] as [string, EventListener][];
  for (const [t, f] of on) window.addEventListener(t, f, true);

  el.modeCleanup = () => {
    document.body.classList.remove('cfw-feedback-mode');
    document.body.style.touchAction = prevTouchAction;
    clearHighlight(el);
    el.hoverEl = null;
    // Done means done: nothing of the mode stays on the page — not a card, not
    // an empty composer resting where the mode had been. Typed words are not
    // the mode's to discard, though: they wait for that element to be opened
    // again (Cancel is the one way to drop them).
    keepDraft(el);
    clearComposers(el);
    for (const n of el.shadow.querySelectorAll('.saved, .leader, .picker-banner')) {
      n.remove();
    }
    fab?.setAttribute('aria-pressed', 'false');
    fab?.classList.remove('open');
    for (const [t, f] of on) window.removeEventListener(t, f, true);
  };
}

/** Leaving the mode takes its cards with it, as the mock's Done does. */
export function exitFeedbackMode(el: FeedbackWidgetEl): void {
  if (!el.feedbackMode) return;
  el.feedbackMode = false;
  el.modeCleanup?.();
  el.modeCleanup = null;
}

/** One node of a press's path: is this the widget's own chrome? */
function isOwnChromeNode(node: EventTarget | null | undefined): boolean {
  const el = node as Element | null | undefined;
  if (el?.nodeType !== 1) return false;
  return el.tagName === TAG.toUpperCase() || el.hasAttribute(IGNORE_ATTR);
}

/**
 * Did this press land on the widget's own controls?
 *
 * Asked of the EVENT, not of the viewport. The press travelled through every
 * node in `composedPath()` on its way to a listener, shadow boundaries
 * included, so the path is the only account of what was actually pressed that
 * no engine and no host page can disagree with.
 *
 * It used to be asked of `document.elementFromPoint(clientX, clientY)`, which
 * is a SECOND hit test against the current layout rather than a record of the
 * first. That worked only because Chromium retargets shadow content to the
 * host, so a press on the composer read back as
 * `<claude-feedback-widget>` and the tag check caught it. Where that second
 * hit test answers with anything else — an engine that hands back the inner
 * shadow node instead of the host, a page that has moved or covered the
 * widget since the press — the widget treats a press on its own Post button
 * as a press on the page: the click is preventDefaulted away and a fresh
 * composer opens ON the button, anchored to the button. That is the reported
 * bug, and it is reproduced in `widget-post-click.test.ts` by giving the page
 * a hit test that does not retarget.
 *
 * The fallback exists for a synthesized event, whose `composedPath()` is
 * empty: `target` alone still catches our chrome in any engine that
 * retargets, and the caller's own viewport check is still behind it.
 */
function pressIsOurs(ev: Event): boolean {
  const path = ev.composedPath();
  return (path.length ? path : [ev.target]).some(isOwnChromeNode);
}

function hitTest(ev: MouseEvent): HTMLElement | null {
  // Our own chrome (FAB, banner, composer, dock, pins) answers for itself.
  if (pressIsOurs(ev)) return null;
  const el = document.elementFromPoint(ev.clientX, ev.clientY);
  if (!el) return null;
  // skip widget chrome
  if (el.closest(`[${IGNORE_ATTR}],${TAG}`)) return null;
  return lift(el);
}

/**
 * A press on an icon lands on a shape inside its <svg>, a <circle> with no
 * id, class or words. The comment is about the button or link the icon
 * draws, so that is what it anchors to. A shape in no control stays itself:
 * a chart's bars and labels are each something to comment on.
 */
const lift = (el: Element): HTMLElement =>
  (el instanceof SVGElement && el.closest('a,button,[role=button]')) || (el as HTMLElement);

/** The other half of `hitTest`'s question, asked of a mutation record rather
 *  than a pointer: writes the widget made itself must not re-enter the
 *  render loop. */
export function isInOwnChrome(node: Node): boolean {
  for (let n: Node | null = node; n; n = n.parentNode) {
    if (isOwnChromeNode(n) || (n as Element).id === 'cfw-light-styles') return true;
  }
  return false;
}

const HIGHLIGHT_OUTLINE = '2px solid #2e7dd7';

/**
 * The outline is a SELECTION: at most one element on the page wears it, and
 * the state that says which one lives here rather than on the widget, so two
 * widgets embedded on one page still paint one highlight between them.
 *
 * What the page had before is remembered off-DOM. It used to ride a
 * `data-cfw-prev-outline` attribute, which had two costs. A second
 * `highlight()` on an element already highlighted — every pointermove within
 * one element fired one — re-read `style.outline` and saved the picker's own
 * colour as the "previous" value, so restoring painted the highlight back on
 * for good. And an element fingerprint captures every `data-*` attribute, so
 * the bookkeeping was copied into the anchor of every thread posted from a
 * hovered element.
 */
const prevOutline = new WeakMap<HTMLElement, string>();
let highlighted: HTMLElement | null = null;
/** The widget whose pick the current outline belongs to. Two widgets on one
 *  page still paint one highlight between them, but only the one that took
 *  it may give it back — otherwise a widget closing its own composer strips
 *  the outline off the element the OTHER widget is still composing about. */
let highlightOwner: FeedbackWidgetEl | null = null;

export function setHighlight(owner: FeedbackWidgetEl, target: HTMLElement | null): void {
  if (highlighted !== target) {
    if (highlighted) {
      highlighted.style.outline = prevOutline.get(highlighted) ?? '';
      prevOutline.delete(highlighted);
    }
    highlighted = target;
    if (target) {
      prevOutline.set(target, target.style.outline);
      target.style.outline = HIGHLIGHT_OUTLINE;
    }
  }
  // Re-taken by whoever picked it last, even when the element did not move.
  highlightOwner = target ? owner : null;
}

/** Take the outline away only if this widget is the one wearing it. */
function clearHighlight(owner: FeedbackWidgetEl): void {
  if (highlightOwner !== owner) return;
  setHighlight(owner, null);
}

// --- Composer ---

/** `tap` is the press that picked the element: the anchor keeps where in the
 *  element it landed, so the pin can stand there (`ElementAnchor.at`). */
function openComposerForElement(
  widget: FeedbackWidgetEl,
  el: HTMLElement,
  tap?: PointerEvent,
): void {
  const r = el.getBoundingClientRect();
  const anchor: ElementAnchor = {
    ...createAnchor(el),
    ...(hasContext(widget.currentContext) ? { context: { ...widget.currentContext } } : {}),
  };
  if (tap && r.width && r.height) {
    anchor.at = {
      x: +((tap.clientX - r.left) / r.width).toFixed(3),
      y: +((tap.clientY - r.top) / r.height).toFixed(3),
    };
  }
  showComposer(widget, anchor, el);
}

/** Take the composers off the page for the next one, or for Done. One on its
 *  way finishes off the page, and comes back if it fails; one that was not
 *  sent stays as a card, at its own element. */
function clearComposers(el: FeedbackWidgetEl): void {
  for (const c of el.shadow.querySelectorAll<HTMLElement>('.composer')) {
    c.classList.remove('quick');
    if (c.dataset.sent !== 'no') c.remove();
  }
}

/** How long a post's tick stays up — the saved card, or the panel's. */
const SAVED_MS = 4000;

/**
 * One composer, two faces. Where there is room it is a CARD in the right
 * margin at its element's height (`widget-card.ts` places it), headed with
 * what it is on. At phone width it is ONE row along the bottom (`.quick`) —
 * Cancel, the field, Post — the shape of the doc page's composer, which the
 * owner preferred (2026-09-11). No "on <element>" line there: the outline on
 * the element already says it, and the line and a Done button cost two rows
 * of a screen the keyboard has halved. The page behind holds still, so the
 * element stays on screen and outlined.
 */
export function showComposer(
  el: FeedbackWidgetEl,
  anchor: ElementAnchor,
  target: HTMLElement,
): void {
  // The draft moves with you. Tapping an element while a draft is open
  // RE-ANCHORS what you were writing rather than throwing it away and
  // starting again — the composer is replaced, the sentence is not.
  // Unless this element has words of its own waiting: then those come back,
  // and the ones being left are kept on the element they were about, rather
  // than carried over the top of them.
  const own = drafts.get(target);
  if (own) keepDraft(el);
  const carried = own || openComposer(el)?.querySelector('textarea')?.value || '';
  drafts.delete(target);
  clearComposers(el);
  const quick = isPhoneFace();
  const composer = document.createElement('div');
  composer.className = quick ? 'composer quick' : 'composer';
  cardTarget.set(composer, target);
  cardAnchor.set(composer, anchor);
  // "on <quote>"; the "on" is drawn by the stylesheet, so the text a reader
  // (or a test) takes from the line is the anchor's own words.
  const head = `<b>${escape((target.innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 120) || anchor.snippet.text)}</b>`;
  composer.innerHTML =
    `<div class="composer-snippet">${head}</div>` +
    `<textarea placeholder="Comment on this element…" rows="${quick ? 1 : 3}"></textarea>` +
    '<div class="composer-actions">' +
    '<button class="cancel">Cancel</button>' +
    '<button class="primary submit">Post</button>' +
    '</div>';
  el.shadow.appendChild(composer);
  // Placed before the first paint, so the card never flashes where it isn't.
  placeCards(el);
  const ta = composer.querySelector('textarea') as HTMLTextAreaElement;
  ta.value = carried;
  // Synchronously, inside the handler that opened it: deferred to a timeout
  // this is no longer a user gesture and iOS keeps the keyboard down — the
  // field looks focused and nothing can be typed. `preventScroll`, because
  // the page holds still while you type.
  ta.focus({ preventScroll: true });
  ta.setSelectionRange(carried.length, carried.length);
  ta.addEventListener('input', () => ta.readOnly || saveDraft(el, true, composer));
  if (carried) saveDraft(el, true);
  // The one exception to holding still: an element the panel would sit on
  // top of cannot be "still on screen", so the page moves by the least that
  // clears it — and not at all if that would push its top off the screen.
  // Asked again as you type, because the field grows to four lines and the
  // panel with it, back over the element it had just cleared.
  if (quick) {
    (ta.oninput = () => {
      const r = target.getBoundingClientRect();
      const over = r.bottom - composer.getBoundingClientRect().top + 12;
      if (over > 0 && r.top - over > 8) scrollBy(0, over);
    })();
  }
  // Cancel is NOT Done. It throws the draft away and hands you back the mode,
  // so the next element is one tap away. Leaving the mode is the banner's
  // Done, and it never sits beside Post; at phone width Cancel sits at the
  // far end of the row from Post, for the same reason.
  composer.querySelector('.cancel')?.addEventListener('click', () => {
    dropDraft(el);
    closeComposer(el, composer);
  });
  const submit = composer.querySelector('.submit') as HTMLButtonElement;
  // Say it before the first attempt when the widget already knows.
  if (el.signInToWrite && !el.authToken) composerSignIn(el, composer, submit);
  // One post at a time. Enter is still live with the button disabled, and a
  // key held down repeats, so both doors read the button. The field holds
  // still too: words typed now would go with the card when the comment lands.
  const post = async (): Promise<void> => {
    const text = ta.value.trim();
    if (submit.disabled || !text || !el.user) return;
    composer.dataset.sent = '';
    dropDraft(el);
    // A silent await reads as a dead button — say the click landed.
    ta.readOnly = submit.disabled = true;
    submit.textContent = 'Posting…';
    // A rejected fetch (server unreachable) is a failed post like any
    // other — without the catch it would strand the button at "Posting…".
    const posted = await el.postNewThread(anchor, text).catch(() => false);
    const shown = composer.isConnected;
    if (!posted) {
      // Kept on failure, with the text still in it, and back on the page if
      // the reader had gone on to another element.
      composer.dataset.sent = 'no';
      ta.readOnly = submit.disabled = false;
      submit.textContent = 'Post';
      if (!shown) el.shadow.appendChild(composer);
      saveDraft(el, true, composer);
      if (el.signInToWrite && !el.authToken) composerSignIn(el, composer, submit);
      else composerNote(composer, 'Not sent — post again.');
      placeCards(el);
      return;
    }
    if (shown) closeComposer(el, composer);
    if (quick) {
      // The panel goes back to its prompt with a tick, so the next element
      // can be tapped without re-entering anything.
      const tick = el.shadow.querySelector('.picker-banner .tick') as HTMLElement | null;
      if (tick) {
        tick.hidden = false;
        setTimeout(() => {
          tick.hidden = true;
        }, SAVED_MS);
      }
    } else if (shown) {
      // The card you typed in BECOMES the saved comment, where it stood,
      // with its line and a tick — "did that land" is asked about this card,
      // so the answer is on it. It is only a moment: the pin carries the
      // thread after that.
      composer.className = 'saved';
      composer.innerHTML = `<div class="saved-on"><span class="tick">Saved</span>${head}</div><div class="saved-text">${escape(text)}</div>`;
      el.shadow.appendChild(composer);
      setTimeout(() => composer.remove(), SAVED_MS);
    }
    // Commenting is a MODE: posting leaves you in it, so several comments in
    // a row cost one entry and one exit — the next click or tap on the page
    // opens the next one.
  };
  submit.addEventListener('click', () => void post());
  sendOnEnter(ta, () => void post());
}

/** Dismissing the composer — cancelled, escaped or posted — takes the
 *  element's outline with it, unless the reader has gone on to another. */
function closeComposer(el: FeedbackWidgetEl, composer: Element): void {
  composer.remove();
  if (cardTarget.get(composer) !== el.hoverEl) return;
  clearHighlight(el);
  el.hoverEl = null;
}
