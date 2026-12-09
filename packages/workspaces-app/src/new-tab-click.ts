/**
 * In-app navigation that keeps the browser's link conventions.
 *
 * A plain left click on a row, a nav item or a Library place moves this page
 * in place (the board's own routing). Cmd/Ctrl-click and middle-click open
 * the place in another tab, and Shift-click in another window, the way they
 * would on any link.
 *
 * Two kinds of element take part:
 *
 * - A real `<a href>` already gets those conventions from the browser. Its
 *   in-place handler only has to ask `isPlainClick` before it takes the
 *   click over; anything else is left to the browser.
 * - An element that cannot be a link (a row holding its own controls, a
 *   button styled as a row) carries `data-href` with the address it opens.
 *   `installNewTabClicks` listens once, at the document, before any row
 *   handler, and opens that address in a new tab for a modifier or middle
 *   click. A control inside the row (a status select, an assignee button)
 *   keeps its own clicks.
 */

/** A plain left click with no modifier: the one click a page may take over. */
export function isPlainClick(ev: MouseEvent): boolean {
  return !ev.metaKey && !ev.ctrlKey && !ev.shiftKey && !ev.altKey && ev.button === 0;
}

/**
 * A click the browser would send to another tab or window on a link:
 * Cmd/Ctrl/Shift with the primary button, or the middle button. Alt is not
 * one — on a link it downloads, which an in-app place has no meaning for.
 */
export function opensElsewhere(ev: MouseEvent): boolean {
  if (ev.altKey) return false;
  if (ev.button === 1) return true;
  return ev.button === 0 && (ev.metaKey || ev.ctrlKey || ev.shiftKey);
}

/** Elements that answer a click themselves. A modifier click on one of these
 *  inside a `data-href` row belongs to it, not to the row. A `data-href` host
 *  is found before this test, so a row that is itself a tab stop still opens. */
const OWN_CLICK = [
  'a[href]',
  'button',
  'input',
  'select',
  'textarea',
  'label',
  'summary',
  '[contenteditable]',
  '[role=button]',
  '[role=link]',
  '[role=menuitem]',
  '[role=checkbox]',
  '[role=switch]',
  '[role=tab]',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

/** The `data-href` host a click on `target` belongs to, or null (see
 *  `newTabHrefOf`). */
function newTabHostOf(target: EventTarget | null): Element | null {
  let node = target instanceof Element ? target : null;
  while (node) {
    if (node.getAttribute('data-href')) return node;
    if (node.matches(OWN_CLICK) && node.getAttribute('contenteditable') !== 'false') return null;
    node = node.parentElement;
  }
  return null;
}

/**
 * The address a click on `target` opens elsewhere, or null when the click is
 * not ours: no `data-href` host above it, or a control of its own between the
 * target and that host. A `[contenteditable="false"]` is not a control.
 */
export function newTabHrefOf(target: EventTarget | null): string | null {
  return newTabHostOf(target)?.getAttribute('data-href') ?? null;
}

/** Fired (bubbling) on a `data-href` host after its address was opened
 *  elsewhere, for a row whose plain click has a side effect beyond moving the
 *  page — a For-you row marks itself seen. */
export const OPENED_ELSEWHERE = 'cw-opened-elsewhere';

/** The parts of the reader's gesture that say where the address goes. */
export interface ElsewhereGesture {
  button: number;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
}

/** What `installNewTabClicks` opens with — `openWithWindow` in the browser. */
export type OpenElsewhere = (href: string, gesture: ElsewhereGesture) => void;

/**
 * Opens `href` with `window.open` from inside the reader's own click, and
 * lets the browser read the gesture. Measured in Chrome 158 (headless, CDP
 * trusted input) against a real `<a href>` on the same page: Cmd and middle
 * click both open a background tab in the same window and Shift opens a new
 * focused window, for the link and for this call alike. No `popup` feature:
 * that would ask for a toolbar-less popup, which a link never opens. A
 * synthetic click on a hidden `<a>` was tried and loses: Chrome drops an
 * untrusted middle click, and navigated this page in place on the board.
 */
export const openWithWindow =
  (win: Pick<Window, 'open'>): OpenElsewhere =>
  (href) => {
    win.open(href, '_blank', 'noopener');
  };

type SelectionMark = Pick<Selection, 'anchorNode' | 'anchorOffset' | 'focusNode' | 'focusOffset'>;

const markOf = (sel: Selection | null | undefined): SelectionMark | null =>
  sel && !sel.isCollapsed
    ? {
        anchorNode: sel.anchorNode,
        anchorOffset: sel.anchorOffset,
        focusNode: sel.focusNode,
        focusOffset: sel.focusOffset,
      }
    : null;

const sameMark = (a: SelectionMark | null, b: SelectionMark | null): boolean =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.anchorNode === b.anchorNode &&
    a.anchorOffset === b.anchorOffset &&
    a.focusNode === b.focusNode &&
    a.focusOffset === b.focusOffset);

/**
 * Listen once on `root`, in the capture phase so no row handler sees the
 * gesture first. Returns the unbind.
 *
 * The click is stopped at the document, so no row handler below moves this
 * page as well. Every other listener on the document itself still runs (the
 * menus' outside-click closers are capture listeners there); no board page
 * listens for clicks in the bubble phase at the document or the window.
 */
export function installNewTabClicks(
  root: Pick<Document, 'addEventListener' | 'removeEventListener'> & {
    getSelection?: () => Selection | null;
  },
  open: OpenElsewhere,
): () => void {
  let before: SelectionMark | null = null;
  const onDown = (ev: Event): void => {
    const me = ev as MouseEvent;
    before = markOf(root.getSelection?.());
    // Shift-mousedown extends the text selection to the row; on a link it
    // does not. Hold it off so Shift-click opens a window and selects nothing.
    if (me.button === 0 && me.shiftKey && !me.altKey && newTabHostOf(me.target)) {
      ev.preventDefault();
    }
  };
  const go = (ev: Event, host: Element, gesture: ElsewhereGesture): void => {
    ev.preventDefault();
    ev.stopPropagation();
    open(host.getAttribute('data-href') ?? '', gesture);
    host.dispatchEvent(new CustomEvent(OPENED_ELSEWHERE, { bubbles: true }));
  };
  const onClick = (ev: Event): void => {
    const me = ev as MouseEvent;
    // `click` carries the primary button with modifiers; `auxclick` carries
    // the middle button. Each type answers only its own half, so a middle
    // click is never opened twice by a browser that sends both.
    if (ev.type === 'click' ? me.button !== 0 : me.button !== 1) return;
    if (!opensElsewhere(me)) return;
    const host = newTabHostOf(me.target);
    if (!host) return;
    // A drag that selected text ends in a click too; it was a selection.
    const now = markOf(root.getSelection?.());
    if (now !== null && !sameMark(now, before)) return;
    go(ev, host, me);
  };
  // A row acting as a button opens on Enter; with a modifier held, Enter goes
  // elsewhere as Cmd+Enter does on a real button (whose own click, carrying
  // the modifiers, is answered above).
  const onKey = (ev: Event): void => {
    const ke = ev as KeyboardEvent;
    if (ke.key !== 'Enter' || ke.altKey || !(ke.metaKey || ke.ctrlKey || ke.shiftKey)) return;
    const host = ke.target instanceof Element ? ke.target : null;
    if (
      !host?.getAttribute('data-href') ||
      host.matches('a[href], button, input, select, textarea')
    ) {
      return;
    }
    go(ev, host, { button: 0, metaKey: ke.metaKey, ctrlKey: ke.ctrlKey, shiftKey: ke.shiftKey });
  };
  root.addEventListener('mousedown', onDown, true);
  root.addEventListener('click', onClick, true);
  root.addEventListener('auxclick', onClick, true);
  root.addEventListener('keydown', onKey, true);
  return () => {
    root.removeEventListener('mousedown', onDown, true);
    root.removeEventListener('click', onClick, true);
    root.removeEventListener('auxclick', onClick, true);
    root.removeEventListener('keydown', onKey, true);
  };
}
