/**
 * The workspace board page: a left nav over two panes — Home (the "What's New?"
 * brief, the "For Your Review" queue, and the walkthrough that answers it)
 * and the board (goals as bands, quick add, review banner), with Activity as
 * a view of the board pane. Presence, lead and drift notices live in the
 * settings panel. The board renders in realtime from the ws:<workspaceId>
 * ydoc projection (server-owned `tasks` / `workspace` Y.Maps); every
 * mutation goes through the REST gate — never by writing into the maps,
 * which the server would revert.
 *
 * What is left in THIS file is the boot sequence and the address bar. Every
 * region the boot composes — the board pane, Home, the detail panel, the
 * discussion, the chrome cluster, the islands, the REST reads — is a module
 * that takes `BoardState` plus one explicit dependency object, and hands back
 * the renders the sequence below calls. Read the order of the `const`s in
 * `bootBoard` and you have read the page: nothing between them is a surprise,
 * because a region can only reach what its deps object names.
 */
import type { AcceptSync, FeedbackClient, User } from '@claude-workspaces/core';
import { estimatesShown } from '@claude-workspaces/core/show-estimates';
import type { BootHistory, BootLocation, BootStorage, BootWindow } from '../boot-env.ts';
import { mountCoachCard } from '../coach-card.ts';
import { renderConnectionBanner, watchConnection } from '../connection-state.ts';
import { browserDeviceEnv, syncDeviceContext } from '../device-context.ts';
import type { DocCacheStore } from '../doc-cache.ts';
import { boardSocketUrl, docSocketUrl } from '../doc-path.ts';
import { earlySeed } from '../early-copy.ts';
import { ensureUserIdentity, sessionAnswerOf } from '../identity-prompt.ts';
import { holdKeptPage } from '../kept-shell.ts';
import { wireKeyboardInset } from '../keyboard-inset.ts';
import { type LeadChatMount, mountLeadChat } from '../lead-chat/lead-chat-mount.ts';
import { readyForMocks } from '../mock-ahead.ts';
import { installNewTabClicks, openWithWindow } from '../new-tab-click.ts';
import { createPromptsApi } from '../settings/prompts-api.ts';
import {
  fetchWriteAccess,
  installWriteGateNotice,
  readSessionBody,
  showSignInBar,
} from '../signin/write-gate.ts';
import { installStaleClientNotice } from '../stale-client.ts';
import {
  type BoardState,
  createBoardActions,
  fetchJson,
  fetchJsonOrDropped,
  send,
  showToast,
} from './board-actions.ts';
import { createBoardChromeRegion } from './board-chrome-region.ts';
import { createBoardLoads } from './board-data-loads.ts';
import { createBoardDeepLinks } from './board-deep-links.ts';
import { createBoardDetailPanel } from './board-detail-panel.ts';
import { boardDeviceCopy } from './board-device-copy.ts';
import { createBoardDiscussion } from './board-discussion.ts';
import { type EarlyReads, earlyOr } from './board-early-reads.ts';
import { createBoardHomeRegion } from './board-home-region.ts';
import { mountBoardIsland } from './board-island.tsx';
import { mountBoardIslands } from './board-islands.ts';
import { wireBoardLive } from './board-live-wiring.ts';
import { postLoadReport } from './board-load-report.ts';
import { wireMessagesNav } from './board-messages-nav.ts';
import {
  type BoardTask,
  type BoardWorkspaceInfo,
  type DoneWindow,
  isTaskArchived,
} from './board-model.ts';
import { type BoardNav, paneForNav, voiceBoardContext } from './board-presence-model.ts';
import type { WaStrip } from './board-presence-strip.ts';
import { createBoardProjection, initialBoardState } from './board-projection.ts';
import { mountBoardPromptsPane } from './board-prompts-pane.ts';
import { createBoardQueueOpeners, reviewItemHref } from './board-queue-open.ts';
import { createBoardRegion } from './board-region.ts';
import { renderQuickActions } from './board-render.ts';
import { createBoardReviewController } from './board-review-controller.ts';
import { type WalkSources, reviewQueue } from './board-review-model.ts';
import { wireBoardSettingsPanel } from './board-settings-panel.ts';
import { mountBoardSettingsView } from './board-settings-view.ts';
import { buildShell, wireNavCollapse } from './board-shell.ts';
import { wireBoardShortcuts } from './board-shortcuts.ts';
import { createTaskDetailLoads } from './board-task-detail.ts';
import {
  type BoardLocation,
  type BoardSettingsPlace,
  boardPlaceHref,
  buildBoardUrl,
  goalShareUrl,
  historyStep,
  libraryHref,
  libraryPlaceOf,
  parseBoardLocation,
  resourceOf,
  taskShareUrl,
} from './board-url.ts';
import { createBoardWalkthrough } from './board-walkthrough.ts';
import { mountIslandProbe } from './island-probe.tsx';
import { createLibraryPage } from './library-page.ts';
import { createRepaintGuard } from './repaint-guard.ts';
import { createBannerPlace } from './review-banner-place.ts';

/**
 * Everything the board's boot reaches outside its own module.
 *
 * The page passes the real globals at the bottom of this file; a test passes a
 * throwaway document, a synthetic address and a fake socket. Inside `bootBoard`
 * these are destructured under their own names, so the body reads exactly as it
 * did when they were ambient — see the note on the destructure.
 */
export interface BoardBootEnv {
  document: Document;
  location: BootLocation;
  history: BootHistory;
  localStorage: BootStorage;
  window: BootWindow;
  connect: (url: string, protocol?: undefined, acceptSync?: AcceptSync) => FeedbackClient;
  /**
   * Loads the comment widget into THIS bundle, for a shell that rendered a
   * `<claude-feedback-widget>`. It used to arrive as its own `/widget.esm.js`,
   * which carries a second copy of Yjs, so every board load warned "Yjs was
   * already imported". Loaded here instead it shares the board's chunk of Yjs.
   * A test that renders no widget leaves it out.
   */
  loadWidget?: () => Promise<unknown>;
  /** Loads the Web Awesome presence strip, a chunk of its own. A boot without
   *  it keeps the plain strip. */
  loadPresenceStrip?: () => Promise<WaStrip>;
  /** What the page asked for before this bundle arrived (`board-early-reads.ts`). */
  early?: EarlyReads | null;
  /** This browser's kept copies (`board-device-copy.ts`). A boot without a
   *  store keeps no copy and shows none. */
  copies?: DocCacheStore | null;
  /** The kept board page and its service worker (`offline-worker.ts`). */
  startOffline?: () => void;
}

// The deadline every boot claim is decided by now lives with the claims
// themselves (`board-deep-links.ts`). Re-exported rather than moved outright:
// it is part of this entry's published surface, and a caller asking the page
// how long it waits should not have to know which module holds the timer.
export { WALK_HANDOFF_DEADLINE_MS } from './board-deep-links.ts';

/** How long the feedback launcher waits for the task list before it loads
 *  anyway — a board whose projection never lands still gets its launcher. */
export const FEEDBACK_WIDGET_DEADLINE_MS = 4000;

/**
 * The board's whole boot sequence, as a function of its environment.
 *
 * Nothing here runs on import: the one call at the bottom of this file is what
 * starts the page, and a test calls this with its own document, address and
 * socket instead. The destructure below deliberately re-binds each injected
 * thing to the name it had as a global — `document`, `location`, `history`,
 * `localStorage`, `window`, `connect` — so the lines that follow are the same
 * lines, and what changed is only where those names come from.
 */
export async function bootBoard(env: BoardBootEnv): Promise<void> {
  const { document, location, history, localStorage, window, connect } = env;
  env.startOffline?.();
  // Before any await: a mock's link can be followed before the board is up.
  readyForMocks(document);
  // The feedback launcher comes up once the task list is in, or at a deadline
  // armed here, before any await: it arrived independently of the board when
  // it was a script tag, so a board boot that fails later must not take it
  // with it. It waits because it is a second chunk, a second session read and
  // a second socket, and before this they all ran ahead of the board's own.
  const widgetHost = document.querySelector('claude-feedback-widget') !== null;
  let widgetRequested = false;
  const loadWidgetOnce = (): void => {
    if (!widgetHost || widgetRequested) return;
    widgetRequested = true;
    void env.loadWidget?.();
  };
  if (widgetHost) setTimeout(loadWidgetOnce, FEEDBACK_WIDGET_DEADLINE_MS);

  function workspaceIdFromPath(): string {
    const m = location.pathname.match(/\/workspaces\/([^/?#]+)/);
    return m?.[1] ? decodeURIComponent(m[1]) : '';
  }

  /**
   * The shareable address of one task: the deep link the app reads at start-up,
   * so the link a person pastes into a message opens the workspace AND the task,
   * and says which workspace it belongs to on its face rather than being an
   * opaque id. Always the canonical bare-path shape — `board-url.ts` owns it —
   * whatever nav page it is copied from, because that is the shape the link-chip
   * renderer resolves to a title.
   */
  function taskUrl(taskId: string): string {
    return taskShareUrl(location.origin, workspaceIdFromPath(), taskId);
  }

  /** The same, for a band — `?goal=`. See `taskUrl`. */
  function goalUrl(goalId: string): string {
    return goalShareUrl(location.origin, workspaceIdFromPath(), goalId);
  }

  function wsUrl(docId: string, type: string): string {
    return docSocketUrl(location, docId, type, workspaceIdFromPath());
  }

  // A refused write raises a sign-in prompt wherever it happened. The board's
  // `send()` reports every failure as a toast, and "Couldn't save" is not
  // something a signed-out person can act on. See signin/write-gate.ts.
  installWriteGateNotice();
  const root = document.getElementById('board-root');
  const workspaceId = workspaceIdFromPath();
  if (!root || !workspaceId) {
    loadWidgetOnce();
    return;
  }
  // The one page that may ask for location, once per device (device-context.ts).
  void syncDeviceContext(browserDeviceEnv(localStorage), { mayAsk: true });
  // The coach hears which board he is on; it stops itself for anyone else.
  mountCoachCard({ workspaceId });

  // Publish `--kb-bottom` before anything is drawn. The doc surface has done
  // this since its composer first went under the keyboard; the board is a
  // separate entry point and did not, so every bottom-docked thing here — the
  // task panel's Comment button most visibly — sat under the iOS keyboard and
  // its accessory bar with no scroll left to reach it.
  wireKeyboardInset();

  // ── Realtime: the ws:<id> board doc, opened before anything is awaited ──
  //
  // The task list waits on this socket and on nothing else the preamble below
  // reads, so it starts first. It used to open after three serial round trips
  // — the write answer, the identity lookup on the same route, then the
  // workspace record — and on a link a round trip away those were most of the
  // wait: through a 120ms-RTT proxy the sync landed at ~1070ms, and at ~670ms
  // once the socket went first. The socket needs neither answer: the board
  // never writes to its doc (every mutation goes through the REST gate), and
  // the upgrade itself marks a socket read-only for a browser that may not
  // write (`routes/upgrade-stream.ts`). The first sync can therefore
  // land before the observers below are wired; the boot's own
  // `readProjection()` before first paint is what picks it up.
  const seed = earlySeed(env.early);
  const client = connect(boardSocketUrl(location, workspaceId), undefined, seed.acceptSync);
  installStaleClientNotice(client);
  // The server rebuilt this board doc while this tab was away, so what the tab
  // holds cannot be reconciled with it — the two sets of structs are
  // concurrent and a Yjs map resolves that by clientID magnitude, which is a
  // coin flip per row. Reloading is the whole answer: the board keeps no local
  // state to lose, `board-projection.ts` never writes to the ydoc, and every
  // board mutation goes through the REST gate. It cannot loop — a reloaded tab
  // comes back with no state, which the server never refuses, or with the
  // snapshot this load fetched from that same doc. The snapshot is `no-store`
  // for this reason too: a kept one could be refused again on every reload.
  // The copy this device keeps never enters this doc (`board-device-copy.ts`).
  client.onReset(() => location.reload());
  client.onReady(() => {
    // The kept page names no board, so its widget learns which from the record.
    const host = document.querySelector('claude-feedback-widget[view=""]');
    const name = client.ydoc.getMap('workspace').get('name');
    if (host && typeof name === 'string') host.setAttribute('view', name);
    loadWidgetOnce();
  });
  // The board doc as the page already asked for it; the socket waits for it.
  void seed.into(client);
  const tasksMap = client.ydoc.getMap('tasks');
  const wsMap = client.ydoc.getMap('workspace');

  // The three reads the preamble needs, started together. One session read
  // answers both the write gate and the identity lookup — they asked the same
  // route one after the other — and the workspace record does not depend on
  // either answer, so it is in flight while they settle.
  const session = earlyOr(env.early?.session, readSessionBody);
  // Both answers are bounded from the moment the read starts, not from when
  // each is asked for: a session route that hangs costs one timeout, not the
  // write gate's and then the identity lookup's back to back.
  const identityAnswer = sessionAnswerOf(session);
  // `?format=json` is what asks for the RECORD. This path also serves the
  // board page — one address, HTML by default — so a read without it would
  // hand this fetch the shell that is currently running it.
  const readRecord = async (): Promise<{ workspace: BoardWorkspaceInfo } | null> => {
    try {
      const res = await fetch(`/workspaces/${encodeURIComponent(workspaceId)}?format=json`);
      deviceCopy.heard(res.status);
      return res.ok ? await res.json() : null;
    } catch {
      return null;
    }
  };
  const initialRead = earlyOr(env.early?.record, readRecord);

  // The rows kept on this device, drawn until the server's are in. Nothing
  // below waits for them.
  let copyChanged = (): void => {};
  const deviceCopy = boardDeviceCopy({
    workspaceId,
    store: env.copies ?? null,
    storage: localStorage,
    session,
    record: initialRead,
    ask: readRecord,
    seed,
    client,
    page: window,
    onChange: () => copyChanged(),
  });
  // What must not be decided on a copy's rows waits here until it is gone.
  const onceCurrent: (() => void)[] = [];
  const rowsCurrent = (): boolean => deviceCopy.rows() === null;
  const whenCurrent = (cb: () => void): void => {
    if (rowsCurrent()) cb();
    else onceCurrent.push(cb);
  };
  const nowCurrent = (): void => {
    if (!rowsCurrent()) return;
    for (const cb of onceCurrent.splice(0)) cb();
  };

  // Same order as the doc surface: the write answer decides whether the name
  // prompt is worth showing. See signin/write-gate.ts.
  const writeAccess = await fetchWriteAccess(session);
  // The bar is raised after `buildShell` below, not here: it mounts as a row
  // under `.board-topbar`, and at this point `#board-root` is still the empty div
  // the server sent. Raised here it would be wiped by the very next
  // `root.innerHTML`.
  const user: User = await ensureUserIdentity(
    new URLSearchParams(location.search).get('as'),
    {
      get: (k) => localStorage.getItem(k),
      set: (k, v) => localStorage.setItem(k, v),
    },
    {
      fetchSession: () => identityAnswer,
      ...(writeAccess.canWrite ? {} : { suppressNamePrompt: true }),
    },
  );
  const author = { id: user.id, name: user.name, kind: user.kind, color: user.color };

  // Everything the address names, read once: nav destination, an open task
  // or goal (and the thread it is aimed at), Home's walkthrough item, the
  // archived filter. The panel ids go straight into state — the projection
  // they resolve against arrives after first paint, and the deadline near the
  // bottom of main() is what finally decides a claim was stale.
  const bootLoc = parseBoardLocation(location.pathname, location.search);
  const state: BoardState = initialBoardState(bootLoc);

  // ── The address bar's working state (functions live next to setNav) ─────
  /** What the URL currently says, in parsed form — `historyStep`'s "prev". */
  let urlLoc: BoardLocation = bootLoc;
  /** True while popstate is writing URL → state, so the renders it triggers
   *  don't write state → URL back over the entry being applied. */
  let applyingHistory = false;
  /** The boot URL's goal claim, held until the projection confirms or the
   *  deadline denies it — `renderDetail` must not clear an unconfirmed goal
   *  the way it clears one that genuinely left the board. */
  let pendingBootGoal = bootLoc.goal;
  /** The boot URL aimed at a thread; checked once against the loaded
   *  discussion, then dropped. */
  let bootThreadPending = bootLoc.thread !== null;
  /** The boot URL named a walkthrough item; opened when the queue holds it. */
  let pendingBootItem = bootLoc.item;

  const initial = await initialRead;
  if (initial) state.info = initial.workspace;
  buildShell(document, root, state.info?.name ?? workspaceId, workspaceId);
  // Now that there is a header to sit under. See signin/write-gate.ts.
  if (!writeAccess.canWrite) showSignInBar();
  // The Preact proving island (hidden; owns its own wrapper under root).
  // buildShell wrote root.innerHTML just above, so this mounts AFTER the last
  // vanilla wipe of root — the contract is that no vanilla code wipes a
  // container while an island lives in it.
  mountIslandProbe(root);

  // The server-owned `tasks` / `workspace` projection, and the two headers
  // that must follow it — `board-projection.ts`. The header paints once from
  // the REST read, whether or not the socket above has synced; the maps
  // arrive through a thunk so the projection reads whatever it holds by then.
  /** Whether the last read took its rows from this device's copy, and whether
   *  the page still shows something one drew. */
  let fromCopy = false;
  let copyOnScreen = false;
  const { readProjection, syncHeader, syncTabTitle } = createBoardProjection({
    state,
    workspaceId,
    document,
    maps: () => {
      const kept = deviceCopy.rows();
      fromCopy = kept !== null;
      return { tasks: kept ?? tasksMap, ws: wsMap };
    },
  });
  // The REST read above already knows whether this board is retired, and the
  // board doc's first sync can be a second away on a cold connection. Paint
  // it now so nobody reads a retired board as live in that window.
  syncHeader();

  const el = (id: string) => document.getElementById(id) as HTMLElement;
  /** A task or goal panel's address over the page the reader is on: what a
   *  Cmd/Ctrl, Shift or middle click on a row opens in a new tab. */
  const panelHref = (at: {
    task?: string;
    goal?: string;
    thread?: string;
    tab?: 'activity';
    archived?: boolean;
  }): string => boardPlaceHref(workspaceId, { nav: state.nav, ...at }, location.search);

  // Every island this page keeps for its whole life, mounted here because
  // `buildShell` above was the last vanilla write of `#board-root`. The handlers
  // are thunks into regions built further down — see board-islands.ts.
  mountBoardIslands({
    state,
    user,
    el,
    openInQueue: (item, index) => openInQueue(item, index),
    openReviewItem: (item) => openReviewItem(item),
    openReviewThread: (item) => openReviewThread(item),
    startWalkthrough: () => startWalkthrough(),
    undoTicketAnswer: (taskId, reviewItemId) => undoTicketAnswer(taskId, reviewItemId),
    openTaskDetail: (task, tab) => openTaskDetail(task, tab),
    commentOnActivity: (taskId, phrase, text) => commentOnActivity(taskId, phrase, text),
    replyOnActivity: (taskId, threadId, text) => replyOnActivity(taskId, threadId, text),
    follow: (key) => live.follower.follow(key),
    jumpTo: (key) => live.follower.jump(key),
    loadPresenceStrip: env.loadPresenceStrip,
    reloadReviewItems: () => loadReviewItems(),
    hrefs: {
      review: (item) =>
        boardPlaceHref(workspaceId, { nav: 'home', item: item.key }, location.search),
      open: (item) => reviewItemHref(item, workspaceId, panelHref),
      task: (taskId, tab) => panelHref({ task: taskId, ...(tab ? { tab } : {}) }),
    },
  });

  // The board had no reading of its own connection at all, in any viewport —
  // during a restart it just stopped updating. Wired here rather than in
  // renderAll: this subscribes once, to THIS client, and the banner it drives
  // is not a projection of board state.
  watchConnection({
    onStatus: (cb) => client.onStatus(cb),
    onView: (view) => renderConnectionBanner(document.getElementById('board-connection'), view),
  });

  // ── The projections every region reads ──────────────────────────────────
  const taskList = () => [...state.tasks.values()];
  const titleOf = (taskId: string) => state.tasks.get(taskId)?.title ?? taskId;

  /** Re-derived on every render rather than stored: the decision half comes
   *  from the live projection, so an answer anyone posts drops its item out
   *  without a fetch.
   *
   *  The goal list is what makes the queue's priority order the BOARD's order
   *  rather than a second one — without it every ask lands in one band and the
   *  goal ranking silently does nothing. It comes from the same projection, so
   *  a goal reorder re-ranks the queue on the next render. */
  const currentQueue = () =>
    reviewQueue(taskList(), state.reviewItems, Date.now(), state.info?.goals ?? []);

  // ── Mutations (all through the REST gate) ───────────────────────────────
  //
  // The board's REST verbs live in `board-actions.ts`, bound once to what they
  // used to capture. Built before the regions because every region that offers
  // a gesture ends in one of them; the three repaints they need arrive as
  // thunks, which is the same cycle `board-walkthrough.ts` resolves the same way.
  const actions = createBoardActions({
    workspaceId,
    author,
    state,
    renderAll,
    renderDetail: () => renderDetail(),
    renderLead: () => renderLead(),
    focusTitle: (taskId) => setFocusTitle(taskId),
    location,
    whenCurrent,
  });
  const { newTask, startHuddle, archiveTask } = actions;

  // ── The review queue's controller ───────────────────────────────────────
  //
  // Opening an item, walking a sitting, and answering or asking back live in
  // `board-review-controller.ts`, bound here to what they used to capture.
  const review = createBoardReviewController({
    author,
    state,
    currentQueue,
    renderWalkthrough: () => renderWalkthrough(),
    loadReviewItems: () => loadReviewItems(),
    loadDiscussion: (row, quiet) => loadDiscussion(row, quiet),
    openTaskThread: (taskId, threadId) => openTaskThread(taskId, threadId),
  });
  const {
    startWalkthrough,
    openInQueue,
    answerDecision,
    askOnReviewItem,
    replyToReviewItem,
    saveSecretsOnItem,
    grantOnItem,
    undoTicketAnswer,
    commentOnActivity,
    replyOnActivity,
  } = review;

  // ── The board pane, and the openers that reach it ───────────────────────
  const {
    openTaskDetail,
    boardHandlers,
    knownAgentIds,
    renderLead,
    setShowArchived,
    renderBoardRegion,
    renderActivityRegion,
  } = createBoardRegion({
    state,
    el,
    actions,
    taskList,
    titleOf,
    currentQueue,
    renderDetail: () => renderDetail(),
    renderWalkthrough: () => renderWalkthrough(),
    syncBoardUrl,
    setNav,
    hrefFor: panelHref,
    bannerPlace: createBannerPlace(workspaceId, () => localStorage),
  });

  const { openReviewItem, openReviewThread, openTaskThread } = createBoardQueueOpeners({
    state,
    workspaceId,
    boardHandlers,
    renderDetail: () => renderDetail(),
    location,
  });

  /** Where settings is open, once its view exists (`settingsView`, below). */
  let settingsPlace = (): BoardSettingsPlace | null => null;
  /** The board state the URL names, read whole. `renderDetail`'s task-wins
   *  rule and the walkthrough's "-1 means closed" are folded in here so the
   *  address never claims a panel the screen is not showing. */
  function currentBoardLocation(): BoardLocation {
    const panel = state.detailTaskId ?? state.detailGoalId;
    return {
      nav: state.nav,
      task: state.detailTaskId,
      goal: state.detailTaskId ? null : state.detailGoalId,
      thread: panel ? state.detailThreadId : null,
      item: state.walkIndex >= 0 ? state.walkKey : null,
      archived: state.showArchived,
      tab: state.detailTaskId && state.detailTab === 'activity' ? 'activity' : null,
      settings: settingsPlace(),
    };
  }

  /**
   * The one writer of the address bar. Reads the whole board state, asks
   * `historyStep` whether the change is a new place (push), a rewrite of the
   * current one (replace), or a resource closing, and writes accordingly —
   * every state change the URL can name funnels through here (`renderDetail`,
   * `renderWalkthrough`, `setNav`, `setShowArchived`), so the address bar is
   * always the deep link to what is on screen.
   *
   * Closing unwinds with Back only when THIS document pushed the entry — the
   * marker rides `history.state`. A panel arriving by pasted link is the
   * session's first entry, and Back from it would leave the app; that case
   * rewrites to the clean board URL instead. (`?task=` was replaceState-only
   * for exactly that fear; the marker is what makes push safe.)
   */
  /** Told when the address names a new place; the room hears it. Assigned
   *  once the presence wiring exists, below. */
  let addressMoved: () => void = () => {};
  function syncBoardUrl(): void {
    // While popstate applies an entry, the URL is the input, not the output.
    // While a boot ?item= waits for its queue, the renders that have not
    // opened it yet must not strip the param they have not honoured.
    if (applyingHistory || pendingBootItem) return;
    const next = currentBoardLocation();
    const step = historyStep(urlLoc, next);
    const closing = resourceOf(urlLoc);
    urlLoc = next;
    const url = buildBoardUrl(workspaceId, next, location.search);
    const here = `${location.pathname}${location.search}`;
    if (step === 'push') {
      if (url !== here) history.pushState({ res: resourceOf(next) }, '', url);
    } else if (step === 'close') {
      if ((history.state as { res?: string } | null)?.res === closing) history.back();
      else history.replaceState(null, '', url);
    } else if (url !== here) {
      history.replaceState(history.state, '', url);
    }
    addressMoved();
  }

  /**
   * URL → state, for Back/Forward. The inverse of `syncBoardUrl`, and
   * idempotent: it re-renders whatever the entry names, so landing on a state
   * the click path already produced paints nothing new.
   */
  function applyHistoryLocation(): void {
    const loc = parseBoardLocation(location.pathname, location.search);
    applyingHistory = true;
    try {
      setNav(loc.nav, false);
      setShowArchived(loc.archived);
      showSettingsAt(loc.settings);
      state.detailTaskId = loc.task;
      state.detailTab = loc.tab ?? 'comments';
      state.detailGoalId = loc.goal;
      state.detailThreadId = loc.thread;
      if (loc.item) {
        // Aim the walkthrough where the entry says. If the item was answered
        // since, `walkPosition`'s index fallback lands the reader nearby.
        state.walkProgress = { cleared: 0, last: null };
        state.walkKey = loc.item;
        state.walkIndex = Math.max(state.walkIndex, 0);
      } else if (state.walkIndex >= 0) {
        closeWalkthrough();
      }
      renderWalkthrough();
      renderDetail();
    } finally {
      applyingHistory = false;
    }
    urlLoc = loc;
    addressMoved();
  }

  /** Open or close the settings page as an address says. Assigned with it. */
  let showSettingsAt: (place: BoardSettingsPlace | null) => void = () => {};

  // ── The Home pane ───────────────────────────────────────────────────────
  const { renderHomeRegion, loadHome, loadAgentNotes } = createBoardHomeRegion({
    state,
    workspaceId,
    author,
    user,
    document,
    el,
    currentQueue,
    taskList,
    schedule: (paint) => repaintGuard.schedule(paint),
  });

  // ── The Library page ────────────────────────────────────────────────────
  // Owns its container and its own state; `setNav` only says when to show it.
  const library = createLibraryPage({
    root: el('board-library'),
    workspaceId,
    boardName: () => state.info?.name ?? '',
    fetchJson,
    fetchItems: (path) => fetchJsonOrDropped(path),
    send,
    navigate: (href) => location.assign(href),
    toast: showToast,
    storage: localStorage,
    viewer: () => (user.kind === 'anon' ? null : { id: user.id, name: user.name, kind: user.kind }),
    history,
    here: (list, place, sort) => libraryHref(location.href, list, place, sort ?? null),
    requestedPlace: () => libraryPlaceOf(location.search),
    takeRequestedOpen: () => {
      const url = new URL(location.href);
      const wanted = url.searchParams.get('open');
      if (wanted === null) return null;
      holdKeptPage();
      url.searchParams.delete('open');
      history.replaceState(history.state, '', url.pathname + url.search + url.hash);
      return wanted;
    },
  });
  if (state.nav === 'library') void library.open();

  /**
   * The one writer of `nav`, `pane` and `view`. Four destinations that used to
   * be a pane switch and a toggle button, each setting its own piece of state
   * — so the library and the activity feed had no URL and a reload dropped
   * you back on the board.
   */
  function setNav(nav: BoardNav, push = true): void {
    state.nav = nav;
    state.pane = paneForNav(nav);
    // Leaving the board leaves the restore list. It is a view OF the board,
    // so carrying it across a nav tap would put a reader back on it later
    // with no memory of having asked.
    if (state.showArchived) setShowArchived(false);
    state.view = nav === 'activity' || nav === 'library' ? nav : 'board';
    // Arriving at Home means arriving at the TOP of Home: `/workspaces/<id>/home`
    // names the Home page, and the walkthrough's own address is that page plus
    // `?item=`. Unconditional — tapping Home while already on Home is exactly
    // the case that used to do nothing at all, with the reader stuck on a
    // review card and only its own close button out.
    if (nav === 'home') closeWalkthrough();
    // The address follows the state: a changed destination is a push, a
    // same-nav tap rewrites in place, and the walkthrough the line above
    // closed unwinds — `historyStep` owns the distinction, so `same` gates
    // nothing here any more. `push=false` is the popstate path, where the URL
    // is the input rather than the output.
    if (push) syncBoardUrl();
    syncTabTitle();
    renderHomeRegion();
    renderBoardRegion();
    renderActivityRegion();
    if (nav === 'home') void loadHome();
    if (nav === 'activity') void loadEvents();
    if (nav === 'library') void library.open();
  }

  // ── Task discussion ─────────────────────────────────────────────────────
  const discussion = createBoardDiscussion({
    state,
    author,
    renderDetail: () => renderDetail(),
  });
  const { loadDiscussion } = discussion;

  // ── The detail panel ────────────────────────────────────────────────────
  const { renderDetail, setFocusTitle } = createBoardDetailPanel({
    state,
    user,
    workspaceId,
    document,
    taskUrl,
    taskHref: (taskId) => panelHref({ task: taskId }),
    goalUrl,
    actions,
    review,
    discussion,
    taskList,
    titleOf,
    knownAgentIds,
    loadEvents: () => loadEvents(),
    loadTaskDetail: (taskId: string | null) => loadTaskDetail(taskId),
    // Every render of the panel ends here, so the tab names what it opened.
    syncBoardUrl: () => {
      syncBoardUrl();
      syncTabTitle();
    },
    connectMarkdown: (docId) => connect(wsUrl(docId, 'markdown')),
    // Already awaited above — the description box is never live before the
    // answer, and never live after a "no".
    canWrite: writeAccess.canWrite,
    boot: {
      goal: () => pendingBootGoal,
      threadPending: () => bootThreadPending,
      clearThread: () => {
        bootThreadPending = false;
      },
    },
  });

  // ── The Home walkthrough ────────────────────────────────────────────────
  //
  // Where the reader stands in the review queue, and what answering does to
  // that position: `board-walkthrough.ts`.
  const walkthrough = createBoardWalkthrough({
    state,
    currentQueue,
    el,
    syncBoardUrl,
    renderHomeRegion,
    openReviewItem,
    openReviewThread,
    answerDecision: (task, text, optionId) => answerDecision(task, text, optionId),
    askOnReviewItem: (item, phrase, question) => askOnReviewItem(item, phrase, question),
    replyToReviewItem: (item, text, optionId) => replyToReviewItem(item, text, optionId),
    saveSecretsOnItem: (item, values) => saveSecretsOnItem(item, values),
    grantOnItem: (item, decision) => grantOnItem(item, decision),
    undoTicketAnswer: (taskId, reviewItemId) => undoTicketAnswer(taskId, reviewItemId),
    onQueueDrained: () => chainWalkDrain?.(),
  });
  // Destructured rather than wrapped: a local `function renderWalkthrough`
  // would shadow the real one for anybody — a reader or a source-shape test —
  // looking for where the walk is drawn.
  const { render: renderWalkthrough, close: closeWalkthrough } = walkthrough;

  // Filled in at boot from the landing-page handoff (see walkHandoff below):
  // when the queue drains mid-sitting, this hops to the next workspace still
  // holding items. Null until boot wires it; no-op without a chain.
  let chainWalkDrain: (() => void) | null = null;

  // Also filled in at boot: re-checks an armed ?walk=1 handoff when the task
  // projection arrives. Decisions ride the ydoc, not the REST review-items
  // list, so the first load can resolve before the board has synced — the
  // observer below gives the walk another look at the queue then.
  let autoWalkTick: (() => void) | null = null;
  /** Assigned when settings is wired, below the live wiring. */
  let membersChanged: (() => void) | null = null;
  /** Also assigned there: repaint the Show estimates row. */
  let estimatesChanged: (() => void) | null = null;
  /** The lead chat, mounted below; "Have a meeting" opens its wizard. */
  let leadChat: LeadChatMount | null = null;

  // Which halves of the queue have landed. The armed walk opens only once
  // both are in (or the deadline passes): a walk opened on the review-items
  // half alone aimed at the oldest ask, which the task projection then
  // ranked to the bottom — "Review all" from the landing page opened on
  // N of N. See `walkHandoffReady`.
  const walkSources: WalkSources = { reviewItems: false, projection: false };

  // ── The chrome cluster ──────────────────────────────────────────────────
  const { renderPresenceRegion, renderMe, renderSettingsPanel, agentConnect } =
    createBoardChromeRegion({
      state,
      user,
      el,
      awareness: client.awareness,
      location,
      workspaceId,
    });

  function renderAll(): void {
    // Mounted, not rendered: `renderQuickActions` is a no-op after the first
    // call, so a board repaint cannot rebuild a button mid-request.
    renderQuickActions(el('board-quick'), {
      onNewTask: () => newTask(),
      onStartHuddle: () => startHuddle('plan'),
      onStartMeeting: () => {
        leadChat?.startMeeting();
        return Promise.resolve(true);
      },
      // The board's create buttons are the doc surface's edit toggle: a
      // control that cannot work should say so before it is pressed, not
      // after. The rest of the board's writes still fail loudly through
      // `send()`'s toast and the sign-in prompt — see the PR note.
      canWrite: writeAccess.canWrite,
    });
    renderLead();
    renderMe();
    renderSettingsPanel();
    renderBoardRegion();
    renderActivityRegion();
    renderDetail();
    renderPresenceRegion();
    renderHomeRegion();
  }

  // ── Repaints wait for the reader's finger ───────────────────────────────
  //
  // Reported from the iPad, 2026-08-25: answering a decision review item
  // often took two taps — the first one vanished. Every one of the repaint
  // doors below rebuilds its region with `replaceChildren()`, and iOS Safari
  // drops the synthetic click when the element under the finger is replaced
  // between touchstart and touchend — so a background event landing mid-press
  // ate the tap. The guard parks background-triggered repaints during a press
  // and flushes them (coalesced, latest state wins) once the tap completes.
  // The reader's OWN renders are never deferred: the click that carries them
  // ends the window before their handlers run. Sibling of `discussionIsBusy`,
  // which holds the discussion reload the same way for typing.
  const repaintGuard = createRepaintGuard({ dom: document, win: window });

  // ── What the board keeps learning from the server ───────────────────────
  // The rest of a CLOSED row, for the reader who opens one. Built here rather
  // than inside `createBoardLoads` because it is not one of the three reads
  // that fire on every board event — it fires once per ticket somebody opens.
  const { loadTaskDetail } = createTaskDetailLoads({
    state,
    workspaceId,
    schedule: (paint: () => void) => repaintGuard.schedule(paint),
    renderDetail,
  });
  const { loadReviewItems, loadAgents, loadEvents, repaintQueueRegions } = createBoardLoads({
    state,
    workspaceId,
    schedule: (paint: () => void) => repaintGuard.schedule(paint),
    renderBoardRegion,
    renderHomeRegion,
    renderDetail,
    renderActivityRegion,
    renderPresenceRegion,
    renderLead,
    knownAgentIds,
  });

  // ── Load report ─────────────────────────────────────────────────────────
  // One line per page load, POSTed to /load-reports so "the board was slow"
  // is a recorded fact with phase attribution. What a report CONTAINS is
  // `board-load-report.ts`; what boot owns is when each phase ended — the two
  // stamps below, and the guard that makes the report fire once, when both
  // phases are in or at the fallback deadline if the ydoc never syncs.
  let msToBoot = 0;
  let msToFirstProjection: number | null = null;
  let msToDeviceCopy: number | null = null;
  let loadReportSent = false;
  const sendLoadReport = (): void => {
    if (loadReportSent) return;
    loadReportSent = true;
    postLoadReport({
      workspaceId,
      msToBoot,
      msToFirstProjection,
      earlyCopy: seed.outcome(),
      msToDeviceCopy,
    });
  };
  // ── Wiring ──────────────────────────────────────────────────────────────
  //
  // The ydoc observers, the awareness feed, the SSE listeners and the catch-up
  // are `board-live-wiring.ts`, called here so subscription order is unchanged.
  const live = wireBoardLive({
    workspaceId,
    user,
    state,
    client,
    tasksMap,
    wsMap,
    readProjection,
    repaintGuard,
    repaintQueueRegions,
    autoWalkTick: () => autoWalkTick?.(),
    renderLead,
    renderBoardRegion,
    renderHomeRegion,
    renderDetail,
    renderPresenceRegion,
    // Paced: every agent event asks for these, and a phone pays for each read.
    loadAgents: loadAgents.paced,
    loadEvents,
    loadHome: loadHome.paced,
    loadAgentNotes: loadAgentNotes.paced,
    loadReviewItems: loadReviewItems.paced,
    loadDiscussion,
    libraryChanged: () => {
      if (state.nav === 'library') void library.refresh();
    },
    membersChanged: () => membersChanged?.(),
    agentConnectChanged: () => void agentConnect.refresh(),
    estimatesChanged: () => estimatesChanged?.(),
    location,
    tabStorage: localStorage,
    // A followed spot on this board: the place it names, as Back would.
    showPath: (path) => {
      if (`${location.pathname}${location.search}` !== path) history.pushState(null, '', path);
      pendingBootItem = null;
      pendingBootGoal = null;
      bootThreadPending = false;
      applyHistoryLocation();
    },
  });
  addressMoved = live.moved;

  // Controls.
  // Home / Tasks / Library / Activity — pushState every way, and the back
  // button honours all four.
  for (const btn of document.querySelectorAll<HTMLButtonElement>('.board-nav-item[data-nav]')) {
    btn.dataset.href = boardPlaceHref(
      workspaceId,
      { nav: (btn.dataset.nav as BoardNav) ?? 'tasks' },
      location.search,
    );
    btn.addEventListener('click', () => setNav((btn.dataset.nav as BoardNav) ?? 'tasks'));
  }
  // Cmd/Ctrl, Shift and middle clicks on every `data-href` row, button and
  // nav item open that address in a new tab instead of moving this page.
  installNewTabClicks(document, openWithWindow(document.defaultView ?? globalThis));
  // Rail collapse — the rail's own behaviour, so it lives beside the markup
  // it toggles (`board-shell.ts`). Persisted, so the choice survives reloads.
  wireNavCollapse(document, localStorage);
  window.addEventListener('popstate', () => {
    // A history move is the reader going somewhere; whatever a boot deep link
    // was still waiting for, they have left it behind.
    pendingBootItem = null;
    pendingBootGoal = null;
    bootThreadPending = false;
    applyHistoryLocation();
  });
  (document.getElementById('board-done-filter') as HTMLSelectElement).addEventListener(
    'change',
    (ev) => {
      state.doneWindow = (ev.target as HTMLSelectElement).value as DoneWindow;
      renderBoardRegion();
    },
  );
  // The settings panel's three controls, the ways it opens and closes, and
  // the share button beside it. `board-settings-panel.ts`, called here so the
  // document-level click and keydown listeners register in the same order
  // relative to the ones around them.
  // The settings PAGE — its second-level nav and the two bands' different
  // ways of choosing a type. Mounted before the panel below, which opens it.
  // Through the DOM's own view rather than the injected `window`, which is
  // an EventTarget a test can hand in: the query belongs to the document that
  // is being painted, and a test document without one answers the wide band.
  const narrowBand = document.defaultView?.matchMedia('(max-width: 1100px)') ?? null;
  // The third pane: the seven prompts, read and written where the other two
  // types are rather than on a page whose own nav cannot get back here.
  // `send` is adapted rather than shared — the board calls the parsed body
  // `data` and the prompts api calls it `body`.
  const promptsPane = mountBoardPromptsPane({
    host: el('board-settings-prompts'),
    api: createPromptsApi({
      workspaceId,
      author,
      fetchJson,
      send: async (path, method, body) => {
        const res = await send(path, method, body);
        return { ok: res.ok, status: res.status, body: res.data };
      },
    }),
    toast: showToast,
  });
  const settingsView = mountBoardSettingsView({
    document,
    prompts: promptsPane,
    narrow: () => narrowBand?.matches === true,
    onClose: () => {
      state.settingsOpen = false;
      renderSettingsPanel();
      syncBoardUrl();
    },
    onNav: (nav) => {
      state.settingsOpen = false;
      renderSettingsPanel();
      setNav(nav);
    },
    onType: () => syncBoardUrl(),
  });
  settingsPlace = () => (state.settingsOpen ? (settingsView.type() ?? 'list') : null);
  // A width change between the two bands must not strand a reader on a pane
  // whose nav has just gone — the subnav is drawn on one band and the row
  // list on the other.
  narrowBand?.addEventListener('change', () => settingsView.bandChanged());
  const settingsPanel = wireBoardSettingsPanel({
    document,
    el,
    workspaceId,
    author,
    user,
    fetchJson,
    send,
    showToast,
    isOpen: () => state.settingsOpen,
    setOpen: (open) => {
      state.settingsOpen = open;
      if (!open) syncBoardUrl();
    },
    renderSettingsPanel,
    onOpen: () => {
      settingsView.open();
      syncBoardUrl();
    },
    href: () => location.href,
    estimatesShown: () => estimatesShown(state.info),
  });
  ({ membersChanged, estimatesChanged } = settingsPanel);
  showSettingsAt = (place) => {
    if (!place) {
      if (!state.settingsOpen) return;
      state.settingsOpen = false;
      renderSettingsPanel();
      return;
    }
    settingsPanel.openSettings();
    settingsView.show(place === 'list' ? null : place);
  };
  // The address is the input here, as it is for Back. Opening settings on
  // the phone passes through its list before the pane the address names, and
  // writing that step would tell a follower `?settings=list` between two
  // `?settings=board`s: three navigations, and the follow ends on whichever
  // one lands.
  if (bootLoc.settings) {
    applyingHistory = true;
    try {
      showSettingsAt(bootLoc.settings);
    } finally {
      applyingHistory = false;
    }
  }

  // The chat with the board's lead, its button in the rail's dock (`lead-chat/`).
  leadChat = mountLeadChat({
    workspaceId,
    author,
    dock: el('board-lead-chat'),
    stream: live.stream,
    getContext: () =>
      voiceBoardContext(state.detailTaskId, null, state.detailThreadId, state.reviewItems),
  });
  wireMessagesNav(el('board-nav-messages'), leadChat);

  // Gmail-style row shortcuts — the handler lives in board-shortcuts.ts so a
  // test can call it directly with a state of its own, rather than booting a
  // board first and pressing keys at it.
  wireBoardShortcuts({
    document,
    state,
    el,
    renderDetail,
    archiveTask: (task) => archiveTask(task as BoardTask),
    isArchived: (task) => isTaskArchived(task as BoardTask),
  });

  // Deep links (?task=, ?goal=, ?thread=, Home's ?item=, and the landing
  // page's ?walk=1) went into `state` before the first render — see `bootLoc`
  // at the top of this function. What `board-deep-links.ts` owns is the
  // WAITING: the projection that can confirm a claim lands after first paint,
  // so "not here yet" and "not here" are only distinguishable by a deadline.
  const { deepLinkTick, chainWalkDrain: drainToNextBoard } = createBoardDeepLinks({
    state,
    rowsCurrent,
    whenCurrent,
    bootLoc,
    location,
    currentQueue,
    walkSources,
    openInQueue,
    startWalkthrough,
    syncBoardUrl,
    renderDetail,
    boot: {
      item: () => pendingBootItem,
      clearItem: () => {
        pendingBootItem = null;
      },
      clearGoal: () => {
        pendingBootGoal = null;
      },
    },
  });
  autoWalkTick = deepLinkTick;
  chainWalkDrain = drainToNextBoard;

  // The board itself — bands and rows. Same island contract as the ones in
  // board-islands.ts, mounted once, and the one thing to keep in mind at this
  // call site is that `#board` is the island's host from here on: nothing
  // vanilla may write into it. That is why the restore list moved to
  // `#board-archived` next door.
  //
  // These are the STABLE callbacks; everything that changes per paint
  // (sections, the agent list, the archived count, which pane is showing)
  // arrives through `boardData` in renderBoardRegion, which `renderAll` below
  // is about to call for the first time.
  mountBoardIsland(el('board'), {
    ...boardHandlers,
    onShowArchived: () => setShowArchived(true),
  });

  // First paint from REST (the ydoc syncs in behind it), then the
  // REST-backed regions.
  const draw = (): void => {
    // Until the doc brings the board's own fields, the name comes from the
    // record and the goals from wherever the rows do, with any goal added
    // since: a link to one stays open.
    if (initial && !wsMap.has('id')) {
      const { workspace } = initial;
      const kept = deviceCopy.goals();
      const added = workspace.goals?.filter((g) => !kept?.some((k) => k.id === g.id));
      state.info = { ...workspace, goals: kept ? [...kept, ...(added ?? [])] : workspace.goals };
    }
    readProjection();
    renderAll();
    copyOnScreen = fromCopy;
    if (fromCopy) msToDeviceCopy ??= Math.round(performance.now());
  };
  draw();
  msToBoot = Math.round(performance.now());
  copyChanged = () => {
    repaintGuard.schedule(draw);
    nowCurrent();
  };
  // The ydoc's initial sync is the phase boundary, not the first tasksMap
  // mutation: an empty workspace's sync changes no task and would otherwise
  // report boot-only after the fallback, and any later peer edit would be
  // mistaken for the initial load (codex review on PR 384). onServerState
  // fires once, after the whole state lands — empty doc included — and at once
  // when it already has. The client's onReady would not do: a broadcast ahead
  // of the state fires it, with one row on screen.
  //
  // Registered here, after the first paint, because the socket now opens
  // before the preamble's awaits and its sync often lands during them. The
  // stamp is when the synced list is ON SCREEN: a sync that beat this paint
  // is stamped now, since `readProjection()` above is what drew it, and one
  // that lands later is stamped after its observer tick has repainted.
  // Stamped at registration instead, a fast sync would read earlier than the
  // list it is meant to time.
  //
  // A seed is a sync for all of this: the whole board doc, moments old, and
  // the list drawn from it is what the reader waited for.
  const projected = (): void => {
    if (msToFirstProjection === null) {
      msToFirstProjection = Math.round(performance.now());
      sendLoadReport();
    }
    // The projection half of the queue is in — an EMPTY board's sync too,
    // which changes no task and so never reaches the observeDeep tick.
    walkSources.projection = true;
    autoWalkTick?.();
  };
  const serverShown = (): void => {
    // The observers have drawn the rows by now, unless the board is empty and
    // its state moved nothing. Anything else the copy drew goes with them.
    if (copyOnScreen) {
      readProjection();
      repaintGuard.schedule(draw);
    }
    projected();
    nowCurrent();
  };
  seed.onServerState(serverShown);
  // Fallback: a load whose ydoc never syncs is the slowest kind and must
  // still get recorded — report boot-only after 15s rather than never.
  setTimeout(sendLoadReport, 15_000);
  void loadAgents();
  // No loadEvents here: the Activity view and the detail panel — the only
  // readers — each fetch the log on their own open, and boot fetching ~590KB
  // nobody is looking at was a measured slice of the iPad's 10-second load
  // (the board-observability ticket). loadEvents itself is gated on a visible reader too,
  // so the SSE refresh calls it safely.
  void loadReviewItems().then(() => {
    walkSources.reviewItems = true;
    deepLinkTick();
  });
  // A deep link straight to /home needs its payload without a nav tap.
  if (state.pane === 'home') void loadHome();
}
