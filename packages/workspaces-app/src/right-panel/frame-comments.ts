/**
 * The Comments tab on a mock's or an app's page: the mock's threads, listed
 * in the right panel beside the lead chat, so a reader has one place to read
 * and answer comments on every page.
 *
 * The cards are the doc's own (`threads.ts`, `doc/thread-card.ts`), dressed by
 * the app's stylesheets the host page links (`mockup-frame.ts`), and fed the
 * way a doc page feeds them: this page holds its own socket to the mock's doc
 * and reads the threads out of it (`doc/thread-projection.ts`), so a comment
 * made anywhere shows here as the doc syncs. Replies, answers, resolves and
 * reopens go to the same thread routes (`doc/thread-actions.ts`).
 *
 * The pins stay in the sandboxed frame, which this page cannot reach into, so
 * the two talk by message (`frame-thread-link.ts`): a thread picked here rings
 * its pin there, and a pin tapped there opens its thread here. The frame keeps
 * its own comment view shut once told this page lists the threads. The host
 * bar's Comments button opens and closes this tab.
 */
import { type FeedbackClient, type Thread, type User, YKey } from '@claude-workspaces/core';
import { createSeenTracker } from '../comment-seen.ts';
import { trackDocAccess } from '../doc-access.ts';
import { createThreadActions } from '../doc/thread-actions.ts';
import { createThreadProjection } from '../doc/thread-projection.ts';
import { installSlotRemeasure } from '../thread-morph.ts';
import { ThreadPanel, type ThreadTab, sizeThreadSlots } from '../threads.ts';
import { linkFrameThreads } from './frame-thread-link.ts';
import { whenPagePanel } from './page-panel.ts';
import { COMMENTS_ICON, type RightPanel } from './right-panel.ts';

export interface FrameComments {
  doc: Document;
  workspaceId: string;
  docId: string;
  user: User;
  /** The host bar's Comments button, when the page drew one. */
  bar: HTMLElement | null;
  /** The mock's frame, or null before the host drew it. */
  frame: () => HTMLIFrameElement | null;
  connect: (url: string) => FeedbackClient;
}

const TABS: Array<[ThreadTab, string]> = [
  ['open', 'Open'],
  ['resolved', 'Resolved'],
  ['all', 'All'],
];

/** The doc's drawer, minus its title row and Close: the panel's tab and
 *  Close stand for them, as they do for a doc's comments in the panel. */
function paneOf(doc: Document): { pane: HTMLElement; list: HTMLElement; tabs: HTMLElement[] } {
  const pane = doc.createElement('aside');
  pane.className = 'frame-threads';
  pane.setAttribute('aria-label', 'Comments');
  const head = doc.createElement('div');
  head.className = 'threads-header';
  const strip = doc.createElement('div');
  strip.className = 'threads-tabs';
  strip.setAttribute('role', 'tablist');
  const tabs = TABS.map(([id, label]) => {
    const b = doc.createElement('button');
    b.type = 'button';
    b.className = id === 'open' ? 'tab active' : 'tab';
    b.dataset.tab = id;
    b.textContent = label;
    return b;
  });
  strip.append(...tabs);
  head.append(strip);
  const list = doc.createElement('div');
  list.id = 'threads-list';
  pane.append(head, list);
  return { pane, list, tabs };
}

/** Mounts the tab; the return takes it down, socket and all. */
export function mountFrameComments(o: FrameComments): () => void {
  const { doc, docId } = o;
  const win = doc.defaultView ?? window;
  const { pane, list, tabs } = paneOf(doc);
  // The cards' toasts (a failed reply, a resolve) need the page's toast.
  if (!doc.getElementById('toast')) {
    const toast = doc.createElement('div');
    toast.id = 'toast';
    toast.className = 'hidden';
    doc.body.append(toast);
  }
  const proto = win.location.protocol === 'https:' ? 'wss' : 'ws';
  const client = o.connect(
    `${proto}://${win.location.host}/workspaces/${encodeURIComponent(o.workspaceId)}` +
      `/docs/${encodeURIComponent(docId)}/y`,
  );
  // A Can view member gets no reply or resolve (`styles.css` hides them
  // under `role-view`), as on the doc's page (`doc/doc-gates.ts`). This page
  // writes nothing into the doc, so it has no refused edits to throw away.
  const offAccess = trackDocAccess(client, () => {}).onChange((a) =>
    doc.body.classList.toggle('role-view', a.role === 'view'),
  );
  const seen = createSeenTracker({ docId });
  // A mock's anchors are elements inside the frame: nothing here resolves a
  // text range, so the projection's editor surface answers nothing.
  const projection = createThreadProjection({
    ydoc: client.ydoc,
    surface: { resolveRel: () => null, setThreadRanges: () => {}, lineForPos: () => null },
    seen,
    onPendingExpiry: () => redraw(),
  });
  const actions = createThreadActions({
    docId,
    user: o.user,
    getSelection: () => null,
    reanchorHint: 'Comment on the mock itself to place it again',
  });
  let rp: RightPanel | null = null;
  let tab: ThreadTab = 'open';
  const link = linkFrameThreads({ win, frame: o.frame, onPin: (id) => open(id) });
  const panel = new ThreadPanel({
    container: list,
    watchRole: true,
    currentUser: o.user,
    isNew: (t) => seen.isNew(t),
    onActiveChange: (id) => {
      if (id) projection.markSeen(id);
    },
    onThreadClick: (id) => {
      panel.setActive(id);
      link.pick(id);
    },
    onReply: (id, text, answersCommentId, optionId) =>
      actions.reply(id, text, answersCommentId, optionId),
    onUndoAnswer: (id, commentId) => void actions.undoAnswer(id, commentId),
    onResolve: (id) => void actions.resolve(id),
    onReopen: (id) => void actions.reopen(id),
    onReanchor: (id) => void actions.reanchor(id),
  });
  client.onReady(() => panel.markSynced());

  const showTab = (next: ThreadTab): void => {
    tab = next;
    for (const b of tabs) b.classList.toggle('active', b.dataset.tab === next);
  };
  for (const b of tabs) {
    b.addEventListener('click', () => {
      const next = (b.dataset.tab ?? 'open') as ThreadTab;
      panel.setTab(next);
      showTab(next);
    });
  }

  /** The count on the tab, and the bar's steady dot while anything is new. */
  function redraw(): void {
    const all = projection.collect();
    panel.setThreads(all);
    const counts = panel.countByStatus();
    rp?.setCount('comments', String(counts.open + counts.orphan));
    const dot = o.bar?.querySelector<HTMLElement>('[data-cw-new]');
    if (dot) dot.hidden = !all.some((t: Thread) => t.status !== 'resolved' && seen.isNew(t));
  }
  // Once a frame, however many changes arrive before it (`review-chrome.ts`).
  let pending: number | null = null;
  const changed = (): void => {
    if (pending !== null) return;
    pending = win.requestAnimationFrame(() => {
      pending = null;
      redraw();
    });
  };
  client.ydoc.getMap('threads').observeDeep(changed);
  // A commenter's held comments ride their own root (`held-threads.ts`).
  client.ydoc.getMap(YKey.heldThreads).observeDeep(changed);
  redraw();

  /** A pin tapped in the frame: its thread, open here. */
  function open(id: string): void {
    if (!rp) return;
    rp.setOn('comments', true);
    rp.select('comments');
    panel.revealThread(id);
    const status = panel.getStatus(id);
    if (status && tab !== 'all') showTab(status === 'resolved' ? 'resolved' : 'open');
  }

  let stopped = false;
  /** Takes the tab out of the panel it is in now. */
  let leave: (() => void) | null = null;
  whenPagePanel(doc, (p) => {
    if (stopped) return () => {};
    const host = p.panel;
    rp = host;
    pane.slot = 'comments';
    p.host.append(pane);
    host.add({
      id: 'comments',
      label: 'Comments',
      icon: COMMENTS_ICON,
      body: { slot: 'comments' },
      rank: 1,
    });
    redraw();
    link.claim();
    // Cards are measured once they can be: when the tab first shows, as the
    // window or the list's width changes, once the fonts land, and when a
    // card's reply box mounts after it was measured.
    const cleanups: Array<() => void> = [];
    const scope = {
      disposed: false,
      listen: (t: EventTarget, type: string, fn: EventListenerOrEventListenerObject) => {
        t.addEventListener(type, fn);
        cleanups.push(() => t.removeEventListener(type, fn));
      },
      onCleanup: (fn: () => void) => cleanups.push(fn),
    };
    installSlotRemeasure(scope, [pane]);
    let shown = false;
    // The bar said what the frame's view last told it; from here it is ours,
    // and `mock-host.ts` leaves it alone. The frame can still send its own
    // view's state before it hears the claim, and that said "closed" over
    // comments the reader had just opened here.
    o.bar?.setAttribute('data-cw-host-list', '');
    o.bar?.setAttribute('aria-pressed', String(host.showing('comments')));
    const off = host.onChange(() => {
      const now = host.showing('comments');
      o.bar?.setAttribute('aria-pressed', String(now));
      if (now && !shown) sizeThreadSlots(list);
      shown = now;
    });
    // The bar's button is this tab's, ahead of the frame's own view, which
    // `mock-host.ts` opens on the same tap.
    const bar = (ev: Event): void => {
      if (!o.bar || !ev.composedPath().includes(o.bar)) return;
      ev.stopPropagation();
      if (host.showing('comments')) host.setOn('comments', false);
      else if (host.isOn('comments')) host.select('comments');
      else host.setOn('comments', true);
    };
    doc.addEventListener('click', bar, true);
    leave = () => {
      leave = null;
      link.release();
      off();
      scope.disposed = true;
      for (const c of cleanups.splice(0)) c();
      doc.removeEventListener('click', bar, true);
      pane.remove();
      // The frame's own view, which the claim kept shut, has the bar again.
      o.bar?.removeAttribute('data-cw-host-list');
      o.bar?.setAttribute('aria-pressed', 'false');
      rp = null;
    };
    const undo = leave;
    return () => {
      if (leave === undo) undo();
    };
  });
  return () => {
    stopped = true;
    leave?.();
    offAccess();
    doc.body.classList.remove('role-view');
    link.stop();
    client.ydoc.getMap('threads').unobserveDeep(changed);
    client.ydoc.getMap(YKey.heldThreads).unobserveDeep(changed);
    if (pending !== null) win.cancelAnimationFrame(pending);
    projection.dispose();
    client.close();
  };
}
