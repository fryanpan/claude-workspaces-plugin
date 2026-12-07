/**
 * The round comment buttons in a markdown doc's bottom-right corner — the
 * speech bubble, the mic and the thread list a mock or an app page shows.
 *
 * Bryan, 14 Nov, on a doc beside a live map embed: "What happened to my
 * commenting tools bottom right?" A doc page had never loaded them; mocks
 * and app pages always had. He approved adding them to docs.
 *
 * The widget is pointed at the doc on screen, so what it takes lands on that
 * doc's threads and reaches the agent watching it. It is created here, per
 * doc mount, and removed when the mount is torn down: the widget has no way
 * to change its doc once it has started, and the page swaps docs in place.
 *
 * Not on a page opened as an embed (`cw-embed=1`), the same rule the app door
 * applies to a board embed's frame (`routes/apps.ts`): an embed is read-only
 * and its host page has its own buttons.
 *
 * The element is made at once and the widget's code follows in its own chunk
 * (`doc-comment-buttons-chunk.ts`), so none of it is in the doc's first load.
 */
import { readDocMeta } from '@claude-workspaces/core';
import { EMBED_PARAM } from '@claude-workspaces/core/board-embeds';
import type * as Y from 'yjs';
import type { MountScope } from '../mount-scope.ts';

/** The widget's tag, as `widget.ts` defines it. */
export const WIDGET_TAG = 'claude-feedback-widget';

/** Whether a page at this address should carry the buttons. */
export function wantsCommentButtons(search: string): boolean {
  return new URLSearchParams(search).get(EMBED_PARAM) !== '1';
}

export interface CommentButtonsOpts {
  doc: Document;
  /** The board in the page's address. */
  workspaceId: string;
  /** The id in the page's address, which may be an alias. */
  docId: string;
  /** The doc's synced state. Its meta names the canonical id, which is the
   *  one the widget is given. */
  ydoc?: Y.Doc;
  /** The page's `location.search`. */
  search: string;
  scope: MountScope;
  /** Brings in the widget and gives the element its mic. A test that only
   *  checks the element passes its own. */
  load?: (el: HTMLElement) => Promise<unknown>;
}

/** The variable doc.css reserves the widget's own dock with. */
export const WIDGET_DOCK_HEIGHT_VAR = '--doc-widget-dock-h';

/**
 * The widget draws its own review-item dock for an ask on one of this doc's
 * threads: a bar fixed across the bottom of the screen. It publishes the
 * bar's height as `--cw-dock-h` on its element (widget-dock.ts) and lifts
 * its own buttons by it, but the doc under the bar knew nothing of it, so
 * the bar covered the doc's last 53px: the foot of a full-height embed at
 * 1180, an embed card's buttons at 390.
 *
 * Copied onto the root as `--doc-widget-dock-h`, which doc.css gives back
 * the way it gives back the doc page's own dock (doc/linked-dock.ts). The
 * widget rewrites its value on every render, so the copy follows the bar as
 * it appears or goes, with no reload. While a bar shows, the bar itself is
 * measured and watched too: the widget does not render again when only the
 * window changes, so a headline that rewraps on a rotation would otherwise
 * leave the old height reserved.
 *
 * The page swaps docs in place, and the next doc's widget can mount before
 * the last doc's scope is torn down. The newest mount owns the variable: an
 * older one, or one whose widget has left the page, never writes it, and its
 * teardown never clears it.
 */
let dockOwner: object | null = null;

function mirrorWidgetDock(el: HTMLElement, root: HTMLElement): () => void {
  const me = {};
  dockOwner = me;
  let watched: Element | null = null;
  const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => sync());
  function sync(): void {
    if (dockOwner !== me || !el.isConnected) return;
    const published = Number.parseFloat(el.style.getPropertyValue('--cw-dock-h')) || 0;
    const bar = published > 0 ? (el.shadowRoot?.querySelector('.cw-dock') ?? null) : null;
    if (bar !== watched) {
      if (watched) resize?.unobserve(watched);
      if (bar) resize?.observe(bar);
      watched = bar;
    }
    const measured = bar ? Math.round(bar.getBoundingClientRect().height) : 0;
    const h = measured > 0 ? measured : published;
    if (h > 0) root.style.setProperty(WIDGET_DOCK_HEIGHT_VAR, `${h}px`);
    else root.style.removeProperty(WIDGET_DOCK_HEIGHT_VAR);
  }
  const observer = new MutationObserver(sync);
  observer.observe(el, { attributes: true, attributeFilter: ['style'] });
  sync();
  return () => {
    observer.disconnect();
    resize?.disconnect();
    if (dockOwner !== me) return;
    dockOwner = null;
    root.style.removeProperty(WIDGET_DOCK_HEIGHT_VAR);
  };
}

const loadChunk = (el: HTMLElement): Promise<unknown> =>
  import('./doc-comment-buttons-chunk.ts').then((m) => m.mountDocWidget(el));

/** Put the widget on this doc, or nothing on an embed. Answers the element. */
export function mountCommentButtons(opts: CommentButtonsOpts): HTMLElement | null {
  const { doc, scope } = opts;
  if (!wantsCommentButtons(opts.search) || scope.disposed) return null;
  // A widget left from a doc whose mount did not clean up would be a second
  // corner of buttons on another doc's threads.
  for (const old of doc.querySelectorAll(WIDGET_TAG)) old.remove();
  const el = doc.createElement(WIDGET_TAG);
  el.setAttribute('workspace-id', opts.workspaceId);
  // The canonical id, never the address's alias. The widget's socket creates
  // a mock that does not exist, and archiving releases the alias, so a widget
  // on the alias reconnected after an archive and made an empty mock under
  // the name the page was opened by.
  el.setAttribute('doc-id', (opts.ydoc && readDocMeta(opts.ydoc).docId) || opts.docId);
  // This page is ours and already knows the reader's name (`mockup-widget.ts`
  // explains the attribute).
  el.setAttribute('identity-scope', 'host');
  doc.body.append(el);
  const stopMirror = mirrorWidgetDock(el, doc.documentElement);
  scope.onCleanup(() => {
    stopMirror();
    el.remove();
  });
  void (opts.load ?? loadChunk)(el).catch(() => {
    // A chunk that failed to load leaves the doc as it was without the
    // buttons; the element with no definition draws nothing.
  });
  return el;
}
