import { workspaceIdFromPath } from '../doc-path.ts';
import {
  currentPageHref,
  followedLinkHref,
  isAppPageHref,
  relativeTargetHref,
  resolveDocLink,
} from '../link-open.ts';

/** A diff-review or folder-browse member's way to open a sibling in-app. */
export interface DocLinkOptions {
  workspaceId: string;
  relPath: string;
  navigate: (url: string) => void;
}

/**
 * A single tap or click opens the link — on a phone and under a mouse
 * alike.
 *
 * Tiptap's own opener is off (`openOnClick: false`) and this replaces it,
 * because the doc is now EDITABLE for everyone who can write it: the
 * Cmd/Ctrl-click this used to require is a gesture a touch screen does not
 * have, and a reader on a phone had no way at all to follow a link in their
 * own notes. The href is still filtered by `safeLinkHref`, so a
 * script-bearing scheme opens nothing.
 *
 * Three gestures are NOT this one:
 *
 * - Alt/Option-click, the deliberate "put the caret in here". This is the
 *   way to edit a link's own words now that a plain click leaves the page,
 *   and it is the only one: a browser sends the FIRST click of a double
 *   click with `detail === 1`, so by the time a second arrives the link has
 *   already opened. Double-click-to-select and click-to-open cannot both
 *   have the plain gesture, and the spec gives it to opening.
 * - Shift-click, which extends a selection across it.
 * - anything but the primary button, which belongs to the context menu.
 *
 * `ev.detail > 1` is still refused, and it is not that missing fourth
 * gesture: it stops the SECOND click of a double click from opening the
 * same link a second time, in a second tab.
 *
 * Bound at the DOM level so it works whether or not the view is editable.
 * Returns the unbind.
 */
export function wireLinkClicks(dom: HTMLElement, docLink: DocLinkOptions | undefined): () => void {
  // The pointer that pressed last. A click a browser sends as a plain
  // MouseEvent (Safari before 17) says nothing of what produced it, and the
  // pointerdown before it always does.
  let lastPointer = '';
  const onPointerDown = (ev: PointerEvent) => {
    lastPointer = ev.pointerType;
  };
  const onLinkClick = (ev: MouseEvent) => {
    if (ev.button !== 0 || ev.detail > 1 || ev.altKey || ev.shiftKey) return;
    const target = ev.target as HTMLElement | null;
    const anchor = target?.closest?.('a[href]') as HTMLAnchorElement | null;
    if (!anchor) return;
    // A link the reader has ALREADY commented on belongs to the comment
    // first UNDER A MOUSE. Its words carry a highlight, and that highlight is
    // the only way into the thread from the prose, so a plain click opens the
    // thread and Cmd/Ctrl-click, the mouse's "open this link, but not here",
    // opens the page. Returning leaves the event to bubble to the
    // `.thread-range` handler on the mount above.
    // A TOUCH tap opens the link like any other: a phone has no Cmd or Ctrl,
    // so giving the tap to the thread left the page unreachable there.
    // Touch is read off the gesture, never the viewport width.
    // Asked of the CLICK TARGET, not of the anchor: a highlight over a link
    // may render as a span inside the `<a>` or as one around it, and only the
    // target is inside both spellings.
    const pointer = (ev as Partial<PointerEvent>).pointerType || lastPointer;
    if (pointer !== 'touch' && !ev.metaKey && !ev.ctrlKey && target?.closest?.('.thread-range'))
      return;
    const href = followedLinkHref(anchor.getAttribute('href'));
    if (!href) return;
    ev.preventDefault();
    ev.stopPropagation();
    const newTab = ev.metaKey || ev.ctrlKey;
    // A member of a diff review or folder browse names its siblings by path
    // (`resolveDocLink`), and they open in-app. Any other relative path names
    // a FILE only the server can match to a doc on the board: the board's
    // open route answers with its page or a not-found page, the two ends a
    // board link has.
    const inApp = docLink
      ? resolveDocLink({
          href,
          reviewId: docLink.workspaceId,
          relPath: docLink.relPath,
          workspaceId: workspaceIdFromPath(location.pathname),
        })
      : null;
    if (inApp && docLink && !newTab) return docLink.navigate(inApp);
    const to = inApp ?? relativeTargetHref(href, location.pathname) ?? href;
    // An app page opens in this tab, keeping chat and voice; Cmd/Ctrl-click
    // still asks for a new one.
    if (!newTab && isAppPageHref(to, currentPageHref())) return window.location.assign(to);
    window.open(to, '_blank', 'noopener,noreferrer');
  };
  dom.addEventListener('pointerdown', onPointerDown, true);
  dom.addEventListener('click', onLinkClick);
  return () => {
    dom.removeEventListener('pointerdown', onPointerDown, true);
    dom.removeEventListener('click', onLinkClick);
  };
}
