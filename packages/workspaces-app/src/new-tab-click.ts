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
 *  inside a `data-href` row belongs to it, not to the row. */
const OWN_CLICK = 'a[href], button, input, select, textarea, label, summary, [contenteditable]';

/**
 * The address a click on `target` opens elsewhere, or null when the click is
 * not ours: no `data-href` host above it, or a control of its own between the
 * target and that host. A `[contenteditable="false"]` is not a control.
 */
export function newTabHrefOf(target: EventTarget | null): string | null {
  let node = target instanceof Element ? target : null;
  while (node) {
    const href = node.getAttribute('data-href');
    if (href) return href;
    if (node.matches(OWN_CLICK) && node.getAttribute('contenteditable') !== 'false') return null;
    node = node.parentElement;
  }
  return null;
}

/** What `installNewTabClicks` opens with — `window.open` in the browser. */
export type OpenElsewhere = (href: string, newWindow: boolean) => void;

export const openWithWindow =
  (win: Pick<Window, 'open'>): OpenElsewhere =>
  (href, newWindow) => {
    // `popup` is the only feature that asks for a window rather than a tab;
    // a browser that ignores it opens a tab, which is still not this page.
    win.open(href, '_blank', newWindow ? 'noopener,popup' : 'noopener');
  };

/**
 * Listen once on `root`, in the capture phase so no row handler sees the
 * click first. Returns the unbind.
 */
export function installNewTabClicks(
  root: Pick<Document, 'addEventListener' | 'removeEventListener'>,
  open: OpenElsewhere,
): () => void {
  const onClick = (ev: Event): void => {
    const me = ev as MouseEvent;
    // `click` carries the primary button with modifiers; `auxclick` carries
    // the middle button. Each type answers only its own half, so a middle
    // click is never opened twice by a browser that sends both.
    if (ev.type === 'click' ? me.button !== 0 : me.button !== 1) return;
    if (!opensElsewhere(me)) return;
    const href = newTabHrefOf(me.target);
    if (!href) return;
    ev.preventDefault();
    ev.stopPropagation();
    open(href, me.shiftKey && !me.metaKey && !me.ctrlKey);
  };
  root.addEventListener('click', onClick, true);
  root.addEventListener('auxclick', onClick, true);
  return () => {
    root.removeEventListener('click', onClick, true);
    root.removeEventListener('auxclick', onClick, true);
  };
}
