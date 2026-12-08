/**
 * A doc's comments as a module of the page's right panel
 * (`right-panel/right-panel.ts`), beside the lead chat: one panel on the
 * right with a tab for each, rather than the comments drawer and the chat's
 * dock side by side (Bryan, 5 Nov).
 *
 * Until the chat builds the panel — it loads in its own chunk, and not at
 * all on a page with no board — the drawer stays where it was, in the doc's
 * grid, and everything here is a no-op. Once the panel exists the drawer's
 * element moves into it, slotted under `comments` so doc.css still styles it,
 * and `#shell[data-rp-comments]` gives back the grid column it held. The
 * drawer's open state and the panel's stay one: the review chrome turns the
 * module on and off as it opens and closes the drawer, and Close or another
 * module ending it closes the drawer.
 */
import { whenPagePanel } from '../right-panel/page-panel.ts';
import { COMMENTS_ICON, type RightPanel } from '../right-panel/right-panel.ts';

/** Above this width the panel docks beside the doc; at or under it the panel
 *  is a sheet over the page (`lead-chat-place.ts`). */
const DOCKS_ABOVE = 1100;

export interface CommentsInPanel {
  /** The drawer opened or closed. */
  setOn(on: boolean): void;
}

export interface CommentsDrawer {
  doc: Document;
  /** `#threads-pane`. */
  pane: HTMLElement;
  shell: HTMLElement;
  /** The top bar's Comments button, and its count. */
  toggle: HTMLButtonElement;
  count: HTMLElement;
  isOpen(): boolean;
  /** Close the drawer, keeping the reader's stored choice. */
  close(): void;
  /** The reader closed it: store that, and close the thread it had open,
   *  as the drawer's own Close does. */
  dismiss(): void;
  /** Size the thread cards, which cannot be measured while hidden. */
  measure(): void;
}

/** One per page: the review chrome mounts again for every doc the reader
 *  opens, over the same drawer, toggle and count elements (the doc page's
 *  markup, which a doc switch keeps), and the newest mount's hooks win. */
const pages = new WeakMap<Document, { cur: CommentsDrawer; panel: RightPanel | null }>();

export function commentsIntoPanel(o: CommentsDrawer): CommentsInPanel {
  const known = pages.get(o.doc);
  const page = known ?? { cur: o, panel: null };
  page.cur = o;
  if (!known) {
    pages.set(o.doc, page);
    whenPagePanel(o.doc, (p) => adopt(page, p.panel, p.host));
  } else if (page.panel) settle(page.panel, o);
  return {
    setOn(on) {
      page.panel?.setOn('comments', on);
    },
  };
}

function adopt(
  page: { cur: CommentsDrawer; panel: RightPanel | null },
  rp: RightPanel,
  host: HTMLElement,
): () => void {
  const o = page.cur;
  page.panel = rp;
  const from = { parent: o.pane.parentNode, next: o.pane.nextSibling };
  o.pane.slot = 'comments';
  host.append(o.pane);
  o.shell.dataset.rpComments = '';
  rp.add({
    id: 'comments',
    label: 'Comments',
    icon: COMMENTS_ICON,
    body: { slot: 'comments' },
    rank: 1,
  });
  const count = (): void => rp.setCount('comments', o.count.textContent?.trim() ?? '');
  const counting = new MutationObserver(count);
  counting.observe(o.count, { childList: true, characterData: true, subtree: true });
  count();
  let shown = false;
  const off = rp.onChange(() => {
    // Only the panel's Close turns the comments off while the drawer is open.
    if (!rp.isOn('comments') && page.cur.isOpen()) page.cur.dismiss();
    const now = rp.showing('comments');
    o.toggle.setAttribute('aria-pressed', String(now));
    if (now && !shown) page.cur.measure();
    shown = now;
  });
  // Open behind the chat's tab, the button brings the comments forward
  // rather than closing them.
  const forward = (e: Event): void => {
    if (!rp.isOn('comments') || rp.showing('comments')) return;
    e.stopImmediatePropagation();
    rp.select('comments');
  };
  o.toggle.addEventListener('click', forward, true);
  settle(rp, o);
  // The chat went away: the drawer goes back into the doc's grid, closed
  // only if it was, and takes its column back.
  return () => {
    off();
    counting.disconnect();
    o.toggle.removeEventListener('click', forward, true);
    page.panel = null;
    o.pane.removeAttribute('slot');
    const next = from.next?.parentNode === from.parent ? from.next : null;
    from.parent?.insertBefore(o.pane, next);
    delete o.shell.dataset.rpComments;
  };
}

/** A drawer open by default stays open where the panel docks beside the
 *  doc; a sheet over the whole doc waits for the reader to ask. */
function settle(rp: RightPanel, o: CommentsDrawer): void {
  const win = o.doc.defaultView;
  if (!o.isOpen()) rp.setOn('comments', false);
  else if (win && win.innerWidth > DOCKS_ABOVE) rp.setOn('comments', true);
  else o.close();
}
