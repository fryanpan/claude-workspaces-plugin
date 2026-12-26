import type { BoardState } from './board-actions.ts';
import { fetchJson } from './board-actions.ts';
import {
  type ActivityEvent,
  type ChatAuditView,
  type ClientRelease,
  type LeadSeatView,
  type PluginRelease,
  type PresenceAgent,
  type UptimeReport,
} from './board-presence-model.ts';
import { type ReviewThreadItem, applyRefresh, refreshReviewItems } from './board-review-model.ts';
/**
 * The three REST reads the board keeps making, and the repaints they arm.
 *
 * One responsibility: everything the board learns from the server AFTER the
 * ydoc projection — the review-items list, the attachment/presence/release
 * read, and the audit log. They belong together because they share one rule
 * that is easy to break in isolation: **a read that never reached the server
 * is not an empty answer.** All three go through `applyRefresh`, so a restart
 * leaves the last good list on screen instead of emptying the presence row,
 * the review strip and the activity feed at once.
 *
 * The second shared rule is the repaint. Each load ends in
 * `schedule(<a stable closure>)` rather than calling the renders directly:
 * these fire constantly (SSE `agent.heartbeat` alone arrives every few
 * seconds) and iOS Safari drops a synthetic click when the element under the
 * finger is replaced mid-press. The three closures below are module-level
 * consts precisely so the guard can coalesce a burst during one press into a
 * single repaint — a fresh arrow per call would defeat that, which is why they
 * are not inlined.
 *
 * `eventsConsumerActive` is the third rule and the reason `loadEvents` lives
 * here rather than beside the Activity view: the log is ~1000 rows (~590KB on
 * the live board) and only two surfaces read it, so the gate belongs at the
 * fetch, where every SSE caller passes through it, not at each call site.
 *
 * `BoardLoadDeps` is the whole list of what these reads may reach.
 */
import type { RecentAnswer } from './recent-answers.ts';

/** Everything the loads need from `bootBoard`, and nothing else. */
export interface BoardLoadDeps {
  /** The board's one projection — every load writes into it. LIVE. */
  state: BoardState;
  /** The board these reads are addressed to. */
  workspaceId: string;
  /** Repaint behind the reader's finger — `repaintGuard.schedule`. A thunk
   *  because the guard is built after this module, and because the closures
   *  handed to it must stay stable for it to coalesce. */
  schedule(paint: () => void): void;
  renderBoardRegion(): void;
  renderHomeRegion(): void;
  renderDetail(): void;
  renderActivityRegion(): void;
  renderPresenceRegion(): void;
  renderLead(): void;
  /** Everyone a task can be handed to besides a person — read before and
   *  after the attachment load, so the pickers repaint on a CHANGE. */
  knownAgentIds(): string[];
}

/** What `bootBoard` keeps: the three loads, plus the one repaint closure the
 *  live wiring schedules on its own. */
export interface BoardLoads {
  /** `.paced()` is the one an event calls (`coalesced`). */
  loadReviewItems: Coalesced;
  loadAgents: Coalesced;
  loadEvents(): Promise<void>;
  /** The three regions the tasks projection and the review-items list feed.
   *  Handed to `wireBoardLive`, which schedules it on every ydoc move. */
  repaintQueueRegions: () => void;
}

export function createBoardLoads(deps: BoardLoadDeps): BoardLoads {
  const {
    state,
    workspaceId,
    schedule,
    renderBoardRegion,
    renderHomeRegion,
    renderDetail,
    renderActivityRegion,
    renderPresenceRegion,
    renderLead,
    knownAgentIds,
  } = deps;

  /** The three regions the tasks projection and the review-items list feed —
   *  every closure here is a STABLE reference, which is what lets the guard
   *  coalesce a burst of events during one press into one repaint. */
  const repaintQueueRegions = (): void => {
    renderBoardRegion();
    renderHomeRegion();
    renderDetail();
  };

  async function fetchReviewItems(): Promise<void> {
    await refreshReviewItems(state, async () => {
      const res = await fetchJson<{ items: ReviewThreadItem[]; answered?: RecentAnswer[] }>(
        `/workspaces/${encodeURIComponent(workspaceId)}/review-items`,
      );
      // Either way the wait is over, and the banner's held room goes if
      // nothing fills it. A later failure does not undo an answer.
      if (res) state.reviewItemsRead = 'answered';
      else state.reviewItemsRead ??= 'unreachable';
      return res;
    });
    // The task panel's review queue is handed down from this same list, so it
    // is stale until this repaint runs — which is why answering a card in the
    // panel repainted nothing at all before it was here.
    schedule(repaintQueueRegions);
  }

  async function fetchAgents(): Promise<void> {
    const res = await fetchJson<{
      attachments: Array<{
        agentId: string;
        state?: PresenceAgent['state'];
        stateLabel?: string;
        lastToolCallAt: number;
        listening?: boolean;
      }>;
      seat?: LeadSeatView;
      pluginRelease?: PluginRelease;
      clientRelease?: ClientRelease;
      chatAudit?: ChatAuditView;
    }>(`/workspaces/${encodeURIComponent(workspaceId)}/agents`);
    const before = knownAgentIds().join('\n');
    // Which sessions can't run what was merged. Rides the read the board
    // already makes, so nobody has to think to check.
    // Same guard as the review strip: a refresh that never reached the server
    // must not empty the presence row. During a restart every session looks
    // detached for as long as the fetch keeps failing, which reads as the
    // fleet going down rather than the server coming back.
    state.pluginRelease = applyRefresh(state.pluginRelease, res, (r) => r.pluginRelease ?? null);
    // …and which client every browser here is running. A failed build keeps
    // the previous release live, which is right — but it announced itself
    // only on the supervisor's stderr, so the split widened unread. Guarded
    // the same way: an unreachable server must not read as "no release".
    state.clientRelease = applyRefresh(state.clientRelease, res, (r) => r.clientRelease ?? null);
    // …and how the fleet is behaving toward the owner. Guarded the same way:
    // a read that never reached the server must not read as a clean week.
    state.chatAudit = applyRefresh(state.chatAudit, res, (r) => r.chatAudit ?? null);
    // Guarded like the releases above: a read that never reached the server
    // must not read as a healthy seat. `?? null` keeps an older server's
    // silence as "no claim", which the strip renders as it always did.
    state.seat = applyRefresh(state.seat, res, (r) => r.seat ?? null);
    state.agents = applyRefresh(state.agents, res, (r) =>
      (r.attachments ?? []).map((a) => ({
        agentId: a.agentId,
        state: a.state ?? 'away',
        stateLabel: a.stateLabel ?? a.state ?? 'away',
        lastToolCallAt: a.lastToolCallAt,
        // Silence means no, and this is the one place that can tell silence
        // apart from an answer. A server too old to stamp the field cannot
        // say whether anybody is on the wire, and "cannot say" must not draw
        // a circle — the strip's whole claim is that a circle means present.
        listening: a.listening === true,
      })),
    );
    renderPresenceRegion();
    // The picker's options come from the attachment list, so a fresh list is
    // also a fresh set of agents to hand the board to.
    renderLead();
    // …and the board and the open task render their pickers from a snapshot
    // taken when they last painted. This load is the ONLY thing that changes
    // that list: the first one lands after the first paint, so without this
    // the very first board offers nobody but 'human' until an unrelated task
    // update happens to repaint it. Guarded on the SET rather than fired on
    // every load, because `agent.heartbeat` arrives constantly and a board
    // re-render would close a picker somebody is reading.
    if (knownAgentIds().join('\n') !== before) {
      schedule(repaintBoardAndDetail);
    }
  }

  /** The agent-set repaint, held off the reader's finger like every other
   *  background repaint (stable reference — see `repaintQueueRegions`). */
  const repaintBoardAndDetail = (): void => {
    renderBoardRegion();
    renderDetail();
  };

  /** The activity log has a reader on screen. Only the Activity view and an
   *  open detail panel render `state.events` — everything else on the board
   *  lives off the projection — so with neither up, fetching ~1000 audit
   *  rows (~590KB on the live board) buys nothing. The SSE listeners
   *  keep calling in; this gate is what makes those calls free until one of
   *  the two readers opens, whose open paths already load on their own. */
  const eventsConsumerActive = (): boolean =>
    state.view === 'activity' || state.detailTaskId !== null || state.detailGoalId !== null;

  async function loadEvents(): Promise<void> {
    if (!eventsConsumerActive()) return;
    const res = await fetchJson<{ events: ActivityEvent[]; uptime: UptimeReport | null }>(
      `/workspaces/${encodeURIComponent(workspaceId)}/events`,
    );
    state.events = applyRefresh(state.events, res, (r) => r.events ?? []);
    state.uptime = applyRefresh(state.uptime, res, (r) => r.uptime ?? null);
    schedule(repaintActivityRegions);
  }

  /** Activity arrives on every board event, and the open panel re-reads the
   *  same rows — so this repaint fires constantly and must queue behind an
   *  in-flight tap. The conditions run at paint time, deliberately: what is
   *  showing when the repaint lands is what decides what it touches. */
  const repaintActivityRegions = (): void => {
    if (state.view === 'activity') renderActivityRegion();
    // The ticket's own Activity tab reads the same rows, so a refresh that
    // repainted only the workspace view left an open panel showing the
    // history as it stood when it opened.
    if (state.detailTaskId || state.detailGoalId) renderDetail();
  };

  return {
    loadReviewItems: coalesced(fetchReviewItems, EVENT_READ_GAP_MS),
    loadAgents: coalesced(fetchAgents, EVENT_READ_GAP_MS),
    loadEvents,
    repaintQueueRegions,
  };
}

/** The least time between two event-driven reads of one resource. An agent
 *  fleet sends several events a second, and each read the board answered it
 *  with was a request on a phone's battery and data: measured at 430x932 with
 *  three agents running, `/review-items` 3-5.5 a second. */
export const EVENT_READ_GAP_MS = 1000;

/** A coalesced read: call it for a read the reader is waiting on, `paced()`
 *  for one an event asked for. */
export interface Coalesced {
  (): Promise<void>;
  paced(): Promise<void>;
}

/**
 * One request in flight per read, however many events ask for it.
 *
 * Every attached agent's heartbeat, attach and stream change arrives as an
 * SSE event that calls `loadAgents`, and every thread event calls
 * `loadReviewItems`. Uncoalesced, six heartbeats landing together were six
 * `/agents` reads on staging, each one a full roster, seat and release read on
 * the server. A call made while a read is out marks it stale instead, and the
 * read runs once more after it lands, so the last event still gets an answer
 * that postdates it. Every caller waiting on either run gets the promise of
 * the run that answers it.
 *
 * `paced()` also waits until `minGapMs` after the last event-driven read
 * started, so a steady stream of events costs at most one read a gap, while a
 * lone event still reads at once. A plain call during that wait ends it: the
 * reader's own action is never held behind the pace.
 */
export function coalesced(run: () => Promise<void>, minGapMs = 0): Coalesced {
  let inFlight: Promise<void> | null = null;
  let pending: 'none' | 'paced' | 'now' = 'none';
  let lastStart = Number.NEGATIVE_INFINITY;
  let wake: (() => void) | null = null;
  const loop = async (): Promise<void> => {
    try {
      while (pending !== 'none') {
        const wait = lastStart + minGapMs - Date.now();
        if (pending === 'paced' && wait > 0) {
          await new Promise<void>((resolve) => {
            wake = resolve;
            setTimeout(resolve, wait);
          });
          wake = null;
        }
        // Only an event's read starts the gap: a reader's own read, or the
        // boot read, must not delay the next event's answer.
        if (pending === 'paced') lastStart = Date.now();
        pending = 'none';
        await run();
      }
    } finally {
      inFlight = null;
    }
  };
  const ask = (mode: 'now' | 'paced'): Promise<void> => {
    if (mode === 'now') {
      pending = 'now';
      wake?.();
    } else if (pending === 'none') {
      pending = 'paced';
    }
    inFlight ??= loop();
    return inFlight;
  };
  const load = (() => ask('now')) as Coalesced;
  load.paced = () => ask('paced');
  return load;
}
