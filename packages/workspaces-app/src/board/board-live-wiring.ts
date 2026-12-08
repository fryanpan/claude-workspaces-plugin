import { COMMENTS_HELD_EVENT, connect } from '@claude-workspaces/core';
import { AGENT_CONNECT_EVENT } from '@claude-workspaces/core/agent-connect';
import { REVIEW_QUEUE_RANKED_EVENT } from '@claude-workspaces/core/review-blocks';
import { estimatesShown } from '@claude-workspaces/core/show-estimates';
/**
 * Everything that makes the board move without anybody touching it: the two
 * ydoc observers, the awareness feed the presence strip reads, the SSE
 * listeners that nudge the REST-backed regions, and the catch-up that refetches
 * after the stream was down.
 *
 * One call, run at the point in `main()` where these statements used to sit, so
 * subscription order is unchanged. `BoardLiveDeps` is the list of what the block
 * reached for out of that closure — and the list is the point: a reader can see
 * that the live path touches every region and four loaders without reading 180
 * lines of listener bodies.
 *
 * Why a push is refetched rather than applied: board changes arrive over the
 * ydoc and repaint from the projection, and SSE only says "that REST-fed list
 * is stale now". Crossing the two would paint a peer's transition twice, from
 * two sources.
 */
import {
  ATTENDING_FIELD,
  FOLLOWING_FIELD,
  LEADS_FIELD,
  PERSON_SPOT_FIELD,
  type PresenceSpot,
  RECORDER_FIELD,
} from '@claude-workspaces/core/workspace-presence';
import type { BootLocation } from '../boot-env.ts';
import { renderLiveStaleNotice, watchConnection, watchLiveSync } from '../connection-state.ts';
import { messageLinkOf } from '../lead-chat/lead-chat-link.ts';
import { recorderToken } from '../lead-chat/recorder-token.ts';
import { LINK_REVIEW_EVENTS, staleLinkReviewMarks } from '../link-titles.ts';
import { watchAttention } from '../presence/attention.ts';
import {
  type BringAlongStorage,
  createBringAlong,
  mountBringAlongOffer,
} from '../presence/bring-along.ts';
import {
  type FollowStorage,
  type Follower,
  createFollower,
  stopOnOwnInput,
} from '../presence/follower.ts';
import {
  onPageScroll,
  pageScroller,
  scrollFraction,
  scrollToFractionWhenDrawn,
} from '../presence/page-scroll.ts';
import { type BoardState, showToast } from './board-actions.ts';
import { discussionIsBusy } from './board-discussion-render.ts';
import { ACTIVITY_REFRESH_EVENTS } from './board-presence-model.ts';
import { startHomeClock } from './home-clock.ts';
import { listenCollabCore, rereadCollabCore, stripToast } from './presence-core-switch.ts';

/** The row shape `loadDiscussion` accepts — a task or a goal, both of which
 *  keep their comments in a body doc, so the id is always resolvable. */
export interface LiveDiscussionRow {
  id: string;
  bodyDocId: string;
}

/** What the live path reaches for. Every entry is something the block below
 *  used to capture from `main()`'s closure; everything it imports outright is
 *  above, not here. */
export interface BoardLiveDeps {
  workspaceId: string;
  /** This browser's identity — the awareness row's `user`. */
  user: { id: string; name: string; color?: string };
  /** The board's working state. The listeners read it to decide what a push is
   *  worth repainting, and never write it. */
  state: BoardState;
  client: ReturnType<typeof connect>;
  tasksMap: { observeDeep: (cb: () => void) => void };
  wsMap: { observeDeep: (cb: () => void) => void };
  /** Pull the ydoc into `state`. Runs synchronously on every observer tick —
   *  state must be current the moment the ydoc moves, even though the paint
   *  that follows is deferred. */
  readProjection: () => void;
  /** The tap-safe repaint door. A background-triggered paint parks here during
   *  a press and flushes, coalesced, once the tap completes. */
  repaintGuard: { schedule: (fn: () => void) => void };
  repaintQueueRegions: () => void;
  /** The armed `?walk=1` handoff's tick, when one is armed. A thunk, because
   *  the variable it reads is assigned after this wiring runs. */
  autoWalkTick: () => void;
  renderLead: () => void;
  renderBoardRegion: () => void;
  renderHomeRegion: () => void;
  renderDetail: () => void;
  renderPresenceRegion: () => void;
  loadAgents: () => Promise<void>;
  loadEvents: () => Promise<void>;
  loadHome: () => Promise<void>;
  /** Home's "Not on a task" list alone, for the `agent.noted` push. */
  loadAgentNotes: () => Promise<void>;
  loadReviewItems: () => Promise<void>;
  loadDiscussion: (row: LiveDiscussionRow, quiet?: boolean) => Promise<void>;
  /** The Library's re-read, which skips itself unless the Library is showing. */
  libraryChanged: () => void;
  /** The members list's re-read, a thunk: settings is wired after this. */
  membersChanged: () => void;
  /** A member's agent connection changed: the bar and the access list re-read. */
  agentConnectChanged: () => void;
  /** The Show estimates row's repaint, a thunk for the same reason. */
  estimatesChanged: () => void;
  /** The address bar the boot was handed. Following a person off this board
   *  leaves through it, so a test can read where the follow sent us. */
  location: Pick<BootLocation, 'assign' | 'pathname' | 'search'>;
  /** Where a follow is kept across pages; `sessionStorage` on the page. */
  followStorage?: FollowStorage;
  /** Shared by this browser's tabs; `localStorage` on the page. A second
   *  tab of a followed person finds the first through it (`bring-along.ts`). */
  tabStorage?: BringAlongStorage;
  /** Open `path`, a page of this board, in place: the tab, panel, thread or
   *  review item it names, as Back and Forward do. */
  showPath: (path: string) => void;
}

/** What can scroll on the board, the panel over it first. */
const BOARD_SCROLL_ROOTS = [
  '#board-detail:not(.hidden)',
  '#board-goal-detail:not(.hidden)',
  '#board-settings-view:not(.hidden)',
  '#board-walkthrough:not(.hidden)',
  '#board-home:not(.hidden)',
  '.board-col',
] as const;

/** Returns the board's feed so the lead chat listens on it rather than
 *  opening a second connection to the same URL, and the follower the
 *  presence chips arm. */
export function wireBoardLive(deps: BoardLiveDeps): {
  stream: EventSource;
  follower: Follower;
  /** The board's address changed: tell the room where this person is now. */
  moved: () => void;
} {
  const {
    workspaceId,
    user,
    state,
    client,
    tasksMap,
    wsMap,
    readProjection,
    repaintGuard,
    repaintQueueRegions,
    autoWalkTick,
    renderLead,
    renderBoardRegion,
    renderHomeRegion,
    renderDetail,
    renderPresenceRegion,
    loadAgents,
    loadEvents,
    loadHome,
    loadAgentNotes,
    loadReviewItems,
    loadDiscussion,
    libraryChanged,
    membersChanged,
    agentConnectChanged,
    estimatesChanged,
    location,
  } = deps;

  // ── Wiring ──────────────────────────────────────────────────────────────
  // Both observers read the projection at once (state must be current the
  // moment the ydoc moves) but paint through the guard: a peer's transition
  // arriving over the ydoc rebuilds the same regions the SSE path does, and
  // was eating taps the same way.
  tasksMap.observeDeep(() => {
    readProjection();
    // Home rides along with the board — without it the first projection lands
    // after Home's first paint and the queue stays empty while the board
    // banner (painted by renderBoardRegion) counts it.
    repaintGuard.schedule(repaintQueueRegions);
    autoWalkTick();
  });
  // Show estimates travels on the workspace map too. A flip repaints the open
  // task panel (its Hands-on and Wall clock fields) and the settings row; the
  // board's goal strips repaint with the region below either way.
  let shownBefore = estimatesShown(state.info);
  let estimatesFlipped = false;
  const repaintWorkspaceRegions = (): void => {
    renderLead();
    renderBoardRegion();
    renderHomeRegion();
    // Goal facts (title, status, owner, due) travel on the WORKSPACE map,
    // not the tasks map — an open goal panel repaints here or shows a peer's
    // rename never.
    if (state.detailGoalId || (estimatesFlipped && state.detailTaskId)) renderDetail();
    if (estimatesFlipped) estimatesChanged();
    estimatesFlipped = false;
  };
  wsMap.observeDeep(() => {
    readProjection();
    const shown = estimatesShown(state.info);
    if (shown !== shownBefore) estimatesFlipped = true;
    shownBefore = shown;
    repaintGuard.schedule(repaintWorkspaceRegions);
  });

  // Where this person is on the board: the tab, and the panel, thread or
  // review item open on it, as the address names them (`messageLinkOf`).
  const scroller = () => pageScroller(document, BOARD_SCROLL_ROOTS);
  const here = (): PresenceSpot => {
    const scroll = scrollFraction(scroller());
    return {
      surface: 'board',
      path:
        messageLinkOf(deps.location.pathname, deps.location.search) ??
        `/workspaces/${encodeURIComponent(workspaceId)}`,
      ...(scroll === undefined ? {} : { scroll }),
    };
  };
  // Whether this tab is the one its person is looking at (`attention.ts`).
  const attention = watchAttention({ win: window, doc: document }, () => {
    const cur = client.awareness.getLocalState() ?? {};
    client.awareness.setLocalState({ ...cur, [ATTENDING_FIELD]: attention.attending() });
  });
  client.awareness.setLocalState({
    // `id` rides along because the presence strip has to know WHO, and a
    // display name cannot answer that — two people called Alex would be one
    // chip, and following either would sometimes land on the other. `User.id`
    // is the stable per-browser id (localStorage, or a known user's own), so
    // it is the same across this person's tabs and different for anybody else:
    // exactly the two things the strip's row key must get right.
    user: { id: user.id, name: user.name, color: user.color },
    surface: 'board',
    [PERSON_SPOT_FIELD]: here(),
    [ATTENDING_FIELD]: attention.attending(),
    // Not yet: `bring-along.ts` decides once the room has synced.
    [LEADS_FIELD]: false,
    // Where a meeting the lead starts records: this tab's lead chat.
    [RECORDER_FIELD]: recorderToken(deps.followStorage ?? sessionStorage),
    lastActive: Date.now(),
  });
  /** One field of this tab's presence, or none with `undefined`. */
  const announceField = (field: string, value: unknown): void => {
    const { [field]: _was, ...cur } = client.awareness.getLocalState() ?? {};
    client.awareness.setLocalState(value === undefined ? cur : { ...cur, [field]: value });
  };
  const moved = (): void => {
    const cur = client.awareness.getLocalState() ?? {};
    const spot = here();
    const was = cur[PERSON_SPOT_FIELD] as PresenceSpot | undefined;
    if (was?.path === spot.path && was?.scroll === spot.scroll) return;
    client.awareness.setLocalState({ ...cur, [PERSON_SPOT_FIELD]: spot, lastActive: Date.now() });
  };
  onPageScroll(document, moved);
  client.awareness.on('update', () => renderPresenceRegion());
  // Follow (§2.7): when the followed person's or agent's spot moves, ours
  // does too — onto any page of the workspace (`presence/follower.ts`). The
  // key names the PARTICIPANT, not one of their connections, so a follow
  // survives the followed person reloading. A spot on the board itself is
  // its address: the tab, panel, thread or item, opened in place.
  /** Ends the wait for the last followed scroll, so a newer one replaces it. */
  let stopScrolling = (): void => {};
  const follower = createFollower({
    room: client.awareness,
    workspaceId,
    here,
    address: () => location.pathname + location.search,
    go: (href) => location.assign(href),
    show: (spot) => {
      if (spot.path) deps.showPath(spot.path);
      // From the next frame, once the page the path showed has room: it may
      // have just shown another tab, or one still filling in.
      const { scroll } = spot;
      stopScrolling();
      if (scroll !== undefined)
        stopScrolling = scrollToFractionWhenDrawn(document, BOARD_SCROLL_ROOTS, scroll);
    },
    storage: deps.followStorage ?? sessionStorage,
    onChange: (key) => {
      state.followedKey = key;
      announceField(FOLLOWING_FIELD, key ?? undefined);
      renderPresenceRegion();
    },
  });
  state.followedKey = follower.key();
  if (state.followedKey) announceField(FOLLOWING_FIELD, state.followedKey);
  // A second tab of a followed person offers to bring them along.
  const bring = createBringAlong({
    room: client.awareness,
    workspaceId,
    storage: deps.tabStorage ?? localStorage,
    setLeads: (leads) => announceField(LEADS_FIELD, leads),
    onOffer: mountBringAlongOffer(document, {
      accept: () => bring.accept(),
      dismiss: () => bring.dismiss(),
    }),
  });
  client.onReady(() => bring.ready());
  // The room may have answered before this ran; no later change would say so.
  follower.refresh();
  stopOnOwnInput(
    window,
    follower,
    (target) => (target instanceof Element ? target.closest('#board-people') !== null : false),
    () => stripToast('Stopped following', showToast),
  );
  let lastActivePush = 0;
  const touch = () => {
    const now = Date.now();
    if (now - lastActivePush < 30_000) return;
    lastActivePush = now;
    const cur = client.awareness.getLocalState() ?? {};
    client.awareness.setLocalState({ ...cur, lastActive: now });
  };
  window.addEventListener('pointerdown', touch, { passive: true });
  window.addEventListener('keydown', touch, { passive: true });
  const presenceTick = setInterval(() => renderPresenceRegion(), 30_000);
  // Home's ages and time-keyed flags advance without a board event: a minute
  // tick, only while Home is showing (home-clock.ts).
  const stopHomeClock = startHomeClock(() => state.pane === 'home', renderHomeRegion);
  window.addEventListener('beforeunload', () => {
    clearInterval(presenceTick);
    stopHomeClock();
    bring.close();
    client.close();
  });

  // SSE: agent presence + activity refresh. Board changes arrive via the
  // ydoc; SSE only nudges the REST-backed regions.
  const es = new EventSource(`/workspaces/${encodeURIComponent(workspaceId)}/events:stream`);
  // `agent.listening` is the one of these four that no store write produces:
  // an agent's stream opening or closing changes who is present and records
  // nothing, so without it a departed session's circle would sit on an open
  // board until some unrelated change happened to trigger a roster read.
  for (const name of ['agent.attached', 'agent.detached', 'agent.heartbeat', 'agent.listening']) {
    es.addEventListener(name, () => void loadAgents());
  }
  // A note no task took was just logged. It is no store event — nothing on
  // the board changed — so none of the listeners below hear it, and Home's
  // "Not on a task" list would wait for an unrelated change. The frame is
  // wordless; the list re-reads its own route. Only while Home is showing.
  es.addEventListener('agent.noted', () => {
    if (state.pane === 'home') void loadAgentNotes();
  });
  // The list lives beside `describeEvent` in board-presence-model, because the two must
  // move together — an event the trail renders but this loop never hears is
  // an Activity tab that silently misses it, on the writer's own screen as
  // much as a peer's (the server echoes local writes back over SSE, which is
  // what puts a row under the due date you just set).
  for (const name of ACTIVITY_REFRESH_EVENTS) {
    es.addEventListener(name, () => {
      void loadEvents();
      // The same board changes stale the Home brief. Refreshing only while
      // Home is showing keeps a background board tab from queueing model
      // calls nobody is reading.
      if (state.pane === 'home') void loadHome();
    });
  }
  // A reply to the question you just asked is the case this whole surface is
  // for, so it lands in the open panel without a reload. These events reach
  // the workspace channel only because a task body doc fans out to it — the
  // board is not subscribed to each task's own doc stream.
  for (const name of ['thread.created', 'thread.replied', 'thread.resolved', 'thread.reopened']) {
    es.addEventListener(name, () => {
      // Every one of these can change what is waiting on a person — a new
      // question arrives, someone answers one, a thread is closed. The strip
      // is the surface that has to be right when Bryan comes back, so it
      // refreshes whether or not a task panel happens to be open.
      void loadReviewItems();
      // Whichever panel is open — a goal's discussion goes as stale as a
      // task's, and it is reached through the same doc, so leaving it out
      // would mean a comment landing on a goal was invisible until the reader
      // closed and reopened the panel.
      const open: LiveDiscussionRow | undefined = state.detailTaskId
        ? state.tasks.get(state.detailTaskId)
        : state.detailGoalId
          ? { id: state.detailGoalId, bodyDocId: `task:${state.detailGoalId}` }
          : undefined;
      if (!open || discussionIsBusy(document)) return;
      void loadDiscussion(open, true);
    });
  }
  // The receipt landing. A doc page repaints from the ydoc sync; the board
  // reads its discussion over REST, so without this frame the second tick
  // would appear on the next reload and nowhere else. It carries no review
  // change, so the queue is left alone — only the open panel repaints.
  es.addEventListener('comment.delivered', () => {
    const open: LiveDiscussionRow | undefined = state.detailTaskId
      ? state.tasks.get(state.detailTaskId)
      : state.detailGoalId
        ? { id: state.detailGoalId, bodyDocId: `task:${state.detailGoalId}` }
        : undefined;
    if (!open || discussionIsBusy(document)) return;
    void loadDiscussion(open, true);
  });

  // Two lists read over REST that only the server sees change: a doc filed,
  // archived or renamed (`page-nudges.ts` on the server), and who has access.
  es.addEventListener('library.changed', () => libraryChanged());
  es.addEventListener('members.changed', () => membersChanged());
  es.addEventListener(AGENT_CONNECT_EVENT, () => {
    agentConnectChanged();
    membersChanged();
  });
  // The owner switched the collab core for this board: redraw the strip.
  listenCollabCore(es);

  // A task going done takes its discussion out of the queue, and so does an
  // item taken back: a reader's Mark read, or a run's output item whose files
  // were all opened. No task row records that, so nothing else repaints it.
  es.addEventListener('task.transitioned', () => void loadReviewItems());
  // A commenter's comment was held for an editor, or an editor released them
  // (`held-threads.ts`): either way a doc's held row came or went. The held
  // frame is wordless and sent to pages only.
  es.addEventListener(COMMENTS_HELD_EVENT, () => void loadReviewItems());
  es.addEventListener('comments.released', () => void loadReviewItems());
  es.addEventListener('review_item.withdrawn', () => void loadReviewItems());
  // The board's lead ranked one of its items: the queue's order moved.
  es.addEventListener(REVIEW_QUEUE_RANKED_EVENT, () => void loadReviewItems());
  // A reader opened a thread on another tab or device: their For you row
  // leaves there too. The frame names nobody, so every page re-reads its own.
  es.addEventListener('thread.seen', () => void loadReviewItems());
  // …and stales every status chip and needs-review mark a pasted link is
  // wearing, so they re-ask on the same push instead of going stale forever.
  for (const name of LINK_REVIEW_EVENTS) es.addEventListener(name, () => staleLinkReviewMarks());

  // ── Catching up after the stream could not reach us ────────────────────
  //
  // Reported 2026-08-19: a new Home queue item did not appear until the page
  // was reloaded. Everything above is correct WHILE the stream is up — an
  // item posted against a healthy staging build paints in about a second.
  // The gap was the window where the stream is down: the server replays
  // nothing (there is no `Last-Event-ID` handling anywhere), and until now
  // every refetch after boot hung off one of these listeners — no error
  // handler, no reopen handler, no visibility handler, no poll. `EventSource`
  // reconnects by itself, so the page came back looking healthy and silently
  // missing whatever was created while it was away. That window is a server
  // restart (so, every deploy), a slept laptop, or a backgrounded phone.
  const streamStatus = (cb: (s: 'open' | 'closed') => void) => {
    es.addEventListener('open', () => cb('open'));
    // EventSource reports both a retriable drop and a fatal one here; the
    // difference does not change what the reader needs, which is a refetch
    // when it comes back and the truth on screen while it has not.
    es.addEventListener('error', () => cb('closed'));
  };
  const onVisible = (cb: () => void) => {
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) cb();
    });
    // A network that comes back without the tab ever being hidden — the
    // phone that changed cells while its owner was reading.
    window.addEventListener('online', () => cb());
  };
  watchLiveSync({
    onStatus: streamStatus,
    onVisible,
    // Everything the listeners above keep fresh, refetched as one batch. The
    // brief is included only while Home is showing, for the same reason the
    // per-event path does it: a background tab must not queue model calls.
    resync: () => {
      void loadAgents();
      void loadEvents();
      void loadReviewItems();
      if (state.pane === 'home') void loadHome();
      libraryChanged();
      membersChanged();
      agentConnectChanged();
      // A flip of the collab core sent while the stream was down.
      void rereadCollabCore(workspaceId);
    },
  });
  // Its own line, under the reconnect banner rather than sharing it: that one
  // is about the editing socket and tells you to keep the tab open, this one
  // is about the queue being a stale read. A reader who is not told acts on
  // the stale list — silence that looks like calm.
  const staleNotice = document.createElement('div');
  staleNotice.className = 'conn-banner conn-banner--stale hidden';
  staleNotice.setAttribute('role', 'status');
  staleNotice.setAttribute('aria-live', 'polite');
  document.getElementById('board-connection')?.after(staleNotice);
  watchConnection({
    onStatus: streamStatus,
    onView: (view) => renderLiveStaleNotice(staleNotice, view),
  });
  return { stream: es, follower, moved };
}
