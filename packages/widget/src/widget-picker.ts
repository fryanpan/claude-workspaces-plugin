import { type ElementAnchor, escapeHtml as escape } from '@claude-workspaces/core';
// Anchor leaves, not the `anchors` namespace — see widget-threads.ts.
import { hasContext } from '@claude-workspaces/core/anchor/context';
import { createAnchor } from '@claude-workspaces/core/anchor/element';
import { sendOnEnter } from '@claude-workspaces/core/send-key';
import { composerNote, composerSignIn } from './widget-auth.ts';
import {
  cardAnchor,
  cardTarget,
  field,
  isPhoneFace,
  openComposer,
  placeCards,
  saveDraft,
} from './widget-card.ts';
import type { FeedbackWidgetEl } from './widget.ts';

/**
 * One comment at a time: arming a pick, deciding what a tap landed on, and
 * the composer that opens beside it.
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

// The FAB arms ONE pick. The pick ends the arming and opens the composer, and
// posting, Cancel or Escape ends the comment: the page is the page's again
// until the FAB is pressed for the next one. It used to be a mode that stayed
// on after a post; the owner found that confusing and it cost the screen.

export function toggleFeedbackMode(el: FeedbackWidgetEl): void {
  if (el.feedbackMode) exitFeedbackMode(el);
  else enterFeedbackMode(el);
}

/** Enter posts, Shift+Enter is a newline — the rule every comment box in
 *  the product keeps (`core/send-key.ts`, which also holds the IME case).
 *  Re-exported rather than wrapped: the widget's bytes are budgeted. */
export { sendOnEnter as submitOnEnter };

/** Arm one pick. A composer already open stays until the pick, which takes
 *  its words to the new element. */
export function enterFeedbackMode(el: FeedbackWidgetEl): void {
  if (el.feedbackMode) return;
  el.modeCleanup?.();
  el.feedbackMode = true;
  // The speech-bubble cursor rides a body class (see injectLightStyles) so
  // it beats per-element cursor styles the host page declares.
  document.body.classList.add('cfw-feedback-mode');
  // iOS Safari fires `click` reliably only on elements that have
  // `cursor: pointer` (or are a button/anchor), and a pick has to catch taps
  // on any element. `pointerup` fires for mouse, touch, and pen regardless of
  // cursor style, and `touch-action: manipulation` suppresses the 300ms
  // double-tap-zoom delay so taps register instantly.
  const prevTouchAction = document.body.style.touchAction;
  document.body.style.touchAction = 'manipulation';
  el.togglePanel(false);
  const fab = el.shadow.querySelector('.fab');
  fab?.setAttribute('aria-pressed', 'true');
  fab?.classList.add('open');

  // The cue, up only until something is picked: the cursor alone cannot tell
  // a phone to tap. At phone width it is a panel along the bottom, off the
  // page's own title.
  const banner = document.createElement('div');
  const face = (): void => {
    banner.className = isPhoneFace() ? 'picker-banner quick' : 'picker-banner';
  };
  face();
  banner.innerHTML =
    `<span>${isPhoneFace() ? 'Tap' : 'Click'} anything to comment.</span>` +
    '<button class="picker-cancel" title="Esc">Cancel</button>';
  banner.querySelector('button')?.addEventListener('click', () => exitFeedbackMode(el));
  el.shadow.appendChild(banner);

  const disarm = (): void => {
    if (!el.feedbackMode) return;
    el.feedbackMode = false;
    document.body.classList.remove('cfw-feedback-mode');
    document.body.style.touchAction = prevTouchAction;
    banner.remove();
    fab?.setAttribute('aria-pressed', 'false');
    fab?.classList.remove('open');
  };
  const onMove = (ev: PointerEvent) => {
    // Skip hover-highlight on touch — fingers don't "hover," and
    // repainting outlines along a drag is just visual noise.
    if (!el.feedbackMode || ev.pointerType === 'touch') return;
    const t = hitTest(ev);
    el.hoverEl = t;
    if (t) setHighlight(el, t);
    else clearHighlight(el);
  };
  const onTap = (ev: PointerEvent) => {
    const t = el.feedbackMode && hitTest(ev);
    // Own chrome (FAB, composer, pins) keeps its normal behavior — a
    // preventDefault here would break the very controls a comment needs.
    if (!t) return;
    ev.preventDefault();
    ev.stopPropagation();
    disarm();
    pick(el, t, ev);
  };
  // A finger's press is followed, AFTER its pointerup, by a compatibility
  // mousedown whose default took focus back off the field the tap had just
  // opened (a mouse's comes first, harmlessly), then by a click: on a link it
  // follows the href off the page, and it is hit-tested where the finger was,
  // by then the phone panel's Cancel. So the press that picks is cancelled at
  // each step; its touchend is what stops a finger's click. Our own chrome is
  // left alone, or its fields could not be focused at all. Cancelling is not
  // enough for the page: a row's handler or a router still hears a cancelled
  // click. Stopped here, in capture on the window, it never reaches the app.
  //
  // The pick is over before the last of those steps, so these listeners stay
  // for the rest of its press and no longer: the next press is the page's,
  // and so is a click no pointer made (`detail` 0: a key, or a script).
  const onDown = (ev: Event) => {
    const fresh = ev.type === 'pointerdown' || (ev.type === 'click' && !(ev as UIEvent).detail);
    if (!el.feedbackMode && fresh) return el.modeCleanup?.();
    if (pressIsOurs(ev)) return;
    ev.stopPropagation();
    ev.preventDefault();
  };
  const on = [
    ['pointermove', onMove],
    ['pointerup', onTap],
    ['pointerdown', onDown],
    ['touchend', onDown],
    ['click', onDown],
    ['resize', face],
  ] as [string, EventListener][];
  for (const [t, f] of on) window.addEventListener(t, f, true);
  el.modeCleanup = () => {
    disarm();
    for (const [t, f] of on) window.removeEventListener(t, f, true);
    el.modeCleanup = null;
  };
}

/** End commenting, picking or writing: nothing of it stays on the page. Typed
 *  words are not this function's to discard: they wait for their element to
 *  be picked again (Cancel is the one way to drop them). */
export function exitFeedbackMode(el: FeedbackWidgetEl): void {
  el.modeCleanup?.();
  const c = openComposer(el);
  if (c) putDown(el, c);
  clearHighlight(el);
  el.hoverEl = null;
  // A comment that failed while the reader was busy with this one.
  const back = el.kept.find((k) => k.dataset.sent === 'back');
  if (back) showComposer(el, back, false);
  if (c) saveDraft(el);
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
  // Our own chrome (FAB, cue, composer, dock, pins) answers for itself.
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

/** Take a composer off the page whole — its words, its anchor and its send —
 *  so picking its element again goes on with the same comment. */
function putDown(el: FeedbackWidgetEl, c: HTMLElement): void {
  c.remove();
  if (field(c).value) el.kept.push(c);
}

/**
 * The composer for the element a press picked: the one that element has
 * waiting, or a new one. Words being written move to the new element, unless
 * they were sent: those stay with the element they were sent about.
 *
 * The anchor keeps where in the element the press landed, so the pin can
 * stand there (`ElementAnchor.at`).
 */
function pick(widget: FeedbackWidgetEl, el: HTMLElement, tap: PointerEvent): void {
  const open = openComposer(widget);
  if (open?.dataset.sent !== undefined) putDown(widget, open);
  const own = widget.kept.find((c) => cardTarget.get(c) === el);
  let text = '';
  if (open?.isConnected) {
    if (own) putDown(widget, open);
    else text = field(open).value;
    open.remove();
  }
  if (own) {
    showComposer(widget, own);
    return;
  }
  const r = el.getBoundingClientRect();
  const anchor: ElementAnchor = {
    ...createAnchor(el),
    ...(hasContext(widget.currentContext) ? { context: { ...widget.currentContext } } : {}),
  };
  if (r.width && r.height) {
    anchor.at = {
      x: +((tap.clientX - r.left) / r.width).toFixed(3),
      y: +((tap.clientY - r.top) / r.height).toFixed(3),
    };
  }
  showComposer(widget, makeComposer(widget, anchor, el, text));
}

/** At phone width the page holds still while you type, with one exception:
 *  an element the panel would sit on top of cannot be "still on screen", so
 *  the page moves by the least that clears it — and not at all if that would
 *  push its top off the screen. Asked again as you type, because the field
 *  grows to four lines and the panel with it. */
function clearOf(composer: HTMLElement): void {
  const r = cardTarget.get(composer)?.getBoundingClientRect();
  if (!r || !isPhoneFace()) return;
  const over = r.bottom - composer.getBoundingClientRect().top + 12;
  if (over > 0 && r.top - over > 8) scrollBy(0, over);
}

/** Put a composer on the page, ready to type in unless the reader did not
 *  ask for it. */
export function showComposer(el: FeedbackWidgetEl, composer: HTMLElement, type = true): void {
  el.kept = el.kept.filter((c) => c !== composer);
  if (composer.dataset.sent === 'back') composer.dataset.sent = 'no';
  el.shadow.appendChild(composer);
  // Touch never hovers, so this is what shows WHICH element it is about.
  const target = cardTarget.get(composer) as HTMLElement;
  el.hoverEl = target;
  setHighlight(el, target);
  // Placed before the first paint, so the card never flashes where it isn't.
  placeCards(el);
  const ta = field(composer);
  if (type) {
    // Synchronously, inside the handler that opened it: deferred to a timeout
    // this is no longer a user gesture and iOS keeps the keyboard down — the
    // field looks focused and nothing can be typed. `preventScroll`, because
    // the page holds still while you type.
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(ta.value.length, ta.value.length);
    clearOf(composer);
  }
  if (ta.value) saveDraft(el);
}

/**
 * One composer, two faces. Where there is room it is a CARD in the right
 * margin at its element's height (`widget-card.ts` places it), headed with
 * what it is on. At phone width it is ONE row along the bottom (`.quick`) —
 * Cancel, the field, Post — the shape of the doc page's composer, which the
 * owner preferred (2026-09-11). No "on <element>" line there: the outline on
 * the element already says it, and the line cost a row of a screen the
 * keyboard has halved.
 *
 * Its `data-sent` is absent while it is being written, empty while the send is
 * out, `no` once that failed, and `back` when it failed off the page and the
 * reader has still to be told.
 */
export function makeComposer(
  el: FeedbackWidgetEl,
  anchor: ElementAnchor,
  target: HTMLElement,
  words: string,
): HTMLElement {
  const composer = document.createElement('div');
  composer.className = 'composer';
  cardTarget.set(composer, target);
  cardAnchor.set(composer, anchor);
  // "on <quote>"; the "on" is drawn by the stylesheet, so the text a reader
  // (or a test) takes from the line is the anchor's own words.
  composer.innerHTML =
    '<div class="leader"></div>' +
    `<div class="composer-snippet"><b>${escape((target.innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 120) || anchor.snippet.text)}</b></div>` +
    '<textarea placeholder="Comment on this element…"></textarea>' +
    '<div class="composer-actions">' +
    '<button class="cancel">Cancel</button>' +
    '<button class="primary submit">Post</button>' +
    '</div>';
  const ta = field(composer);
  ta.value = words;
  ta.addEventListener('input', () => {
    saveDraft(el);
    clearOf(composer);
  });
  const submit = composer.querySelector('.submit') as HTMLButtonElement;
  // Say it before the first attempt when the widget already knows.
  if (el.signInToWrite && !el.authToken) composerSignIn(el, composer, submit);
  // Landed, or cancelled: nothing that happens to a send after that counts.
  let ended = false;
  const end = (cancelled?: Event): void => {
    ended = true;
    el.kept = el.kept.filter((c) => c !== composer);
    const shown = composer.isConnected;
    composer.remove();
    // A landing leaves alone what the reader went on to: another comment, or
    // a pick armed while this one was being sent.
    if (shown) (el.feedbackMode && !cancelled ? clearHighlight : exitFeedbackMode)(el);
    saveDraft(el);
  };
  composer.querySelector('.cancel')?.addEventListener('click', end);
  // Nor does a send of other words: a refusal unlocks them, to edit and post.
  const landed = (text: string): boolean | undefined => {
    if (ended || ta.value.trim() !== text) return;
    end();
    return ended;
  };
  // One post at a time. Enter is still live with the button disabled, and a
  // key held down repeats, so both doors read the button. The field holds
  // still too: words typed now would go with the card when the comment lands.
  // The reader is not held: the page is theirs, Escape takes the composer off
  // it and the send goes on, and a send that fails brings it back.
  const post = async (): Promise<void> => {
    const text = ta.value.trim();
    if (submit.disabled || !text || !el.user) return;
    composer.dataset.sent = '';
    saveDraft(el);
    // A silent await reads as a dead button — say the click landed.
    ta.readOnly = submit.disabled = true;
    submit.textContent = 'Posting…';
    // Nobody answered: the words stay locked, so posting again is the same
    // comment, and a send that lands after all takes the card away.
    const posted = await el.postNewThread(anchor, text, () => landed(text)).catch(() => null);
    if (posted) landed(text);
    if (ended) return;
    composer.dataset.sent = composer.isConnected ? 'no' : 'back';
    ta.readOnly = posted === null;
    submit.disabled = false;
    submit.textContent = 'Post';
    if (el.signInToWrite && !el.authToken) composerSignIn(el, composer, submit);
    else composerNote(composer, 'Not sent — send again.');
    // Busy with another comment: it comes back when that one ends.
    if (!el.feedbackMode && !openComposer(el)) showComposer(el, composer, false);
    placeCards(el);
    saveDraft(el);
  };
  submit.addEventListener('click', () => void post());
  sendOnEnter(ta, () => void post());
  return composer;
}
