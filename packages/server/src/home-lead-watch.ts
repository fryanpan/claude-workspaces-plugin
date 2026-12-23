/**
 * Tells the machines that follow this board's home feed when its lead joins
 * or goes away.
 *
 * Home on another machine re-reads the feed only on a `landing.changed`
 * frame, and an agent attaching sends none, so a lead could work for hours
 * while that machine still said "not live". This sends the frame, once per
 * change: the last `{agentId, live}` a board's feed reported is kept, and
 * only a different pair is news. A heartbeat or a tool call that leaves the
 * pair alone sends nothing.
 *
 * How each change is seen:
 * - joining: `agent.attached`, or the lead's own event stream opening;
 * - a lead with no stream being heard from again: `agent.heartbeat`, or the
 *   sweep, because a tool call has no event;
 * - the seat moving: `workspace.lead_changed`. Closed streams are kept for
 *   every agent, so a seat that moves to one already gone reads as gone, and
 *   one that has come back reads as back;
 * - going away: no event says it. The lead's event stream closing is the
 *   sign. It is held for a few seconds, so a reconnect is not reported. A lead
 *   that never opens a stream is gone when its observed window closes, which
 *   the sweep finds.
 *
 * `live` is stricter here than the delivery check (`hasLiveAttachmentFor`)
 * in one case. That check keeps an agent live for fifteen minutes after its
 * last call while anybody, a browser tab included, is on the board's
 * channel. It answers "may work be sent", not "is the lead there", so a lead
 * whose stream closed is reported gone, unless it has been heard from since.
 *
 * Only boards whose feed has been read are watched, so a server nobody
 * follows sends nothing.
 */
import { LISTENING_DEPARTURE_GRACE_MS } from './agent-listening.ts';
import { tracked, trackedNested } from './held-sizes.ts';
import type { HomeFeedLead } from './home-feed.ts';
import { OBSERVED_LIVE_MS } from './task-agents.ts';

/** The store events after which a board's lead or its state can differ. */
const LEAD_EVENTS = new Set([
  'agent.attached',
  'agent.detached',
  'agent.heartbeat',
  'workspace.lead_changed',
]);

/** The part of `SseBus` this reads. */
export interface LeadStreams {
  onAgentStreams: ((channel: string, agentId: string) => void) | null;
  agentsOn(channel: string): ReadonlySet<string>;
}

export interface HomeLeadWatchDeps {
  /** Whether this server still holds the board. */
  holds(workspaceId: string): boolean;
  /** The board's lead off the attachment table (`leadStatusOf`). */
  status(workspaceId: string): HomeFeedLead | undefined;
  streams: LeadStreams;
  onEvent(listener: (event: { type: string; workspaceId?: string }) => void): () => void;
  /** A followed board's lead changed: send the frame. */
  onChange(): void;
  now?: () => number;
  /** Run `fn` after `ms`; the returned function cancels it. */
  schedule?: (fn: () => void, ms: number) => () => void;
  /** How long a closed stream may take to come back. */
  graceMs?: number;
  /** How often watched boards are re-read. Default 15s; 0 disables it. */
  sweepMs?: number;
}

export interface HomeLeadWatch {
  /** The lead as the feed reports it. Watches the board from here on. */
  read(workspaceId: string): HomeFeedLead | undefined;
  /** Re-read every watched board. The sweep timer calls it. */
  sweep(): void;
  stop(): void;
}

/** An agent whose last event stream closed; `settled` once the grace is over. */
interface Departure {
  at: number;
  settled: boolean;
  cancel: () => void;
}

/** How long a departure is kept: past the delivery check's own window
 *  (`OBSERVED_LIVE_MS`), that check says "not live" without it. */
const FORGET_DEPARTURE_MS = 4 * OBSERVED_LIVE_MS;

const onTimer = (fn: () => void, ms: number): (() => void) => {
  const timer = setTimeout(fn, ms);
  timer.unref();
  return () => clearTimeout(timer);
};

export function createHomeLeadWatch(deps: HomeLeadWatchDeps): HomeLeadWatch {
  const now = deps.now ?? Date.now;
  const schedule = deps.schedule ?? onTimer;
  const graceMs = deps.graceMs ?? LISTENING_DEPARTURE_GRACE_MS;
  /** Board → the pair its feed last reported, as one string. */
  const told = tracked('home-lead-watch.told', new Map<string, string>());
  /** Board → the agents whose stream closed and has not reopened. Every agent,
   *  not only the lead: the seat can move to one that has already gone. */
  const departures = trackedNested(
    'home-lead-watch.departures',
    new Map<string, Map<string, Departure>>(),
  );
  let stopped = false;

  const current = (workspaceId: string): HomeFeedLead | undefined => {
    const lead = deps.status(workspaceId);
    const gone = departures.get(workspaceId)?.get(lead?.agentId ?? '');
    // No `lastSeenAt` is no attachment: it left by name, with nothing to hold.
    if (!lead || !gone || lead.lastSeenAt === undefined) return lead;
    if (!gone.settled) return { ...lead, live: true };
    const heard = Math.max(lead.lastSeenAt, lead.lastToolCallAt ?? 0);
    return heard > gone.at ? lead : { ...lead, live: false };
  };
  const pair = (lead: HomeFeedLead | undefined): string =>
    lead ? `${lead.live}:${lead.agentId ?? ''}` : '';

  /** Report a watched board's lead if it is not what was last reported. */
  const check = (workspaceId: string): void => {
    const before = told.get(workspaceId);
    if (stopped || before === undefined) return;
    const after = pair(current(workspaceId));
    if (after === before) return;
    told.set(workspaceId, after);
    deps.onChange();
  };

  const forget = (workspaceId: string, agentId: string): void => {
    const board = departures.get(workspaceId);
    board?.get(agentId)?.cancel();
    board?.delete(agentId);
    if (board?.size === 0) departures.delete(workspaceId);
  };
  const forgetBoard = (workspaceId: string): void => {
    for (const departure of departures.get(workspaceId)?.values() ?? []) departure.cancel();
    departures.delete(workspaceId);
  };

  const inner = deps.streams.onAgentStreams;
  deps.streams.onAgentStreams = (channel, agentId) => {
    inner?.(channel, agentId);
    if (stopped || !channel.startsWith('ws~')) return;
    const workspaceId = channel.slice('ws~'.length);
    forget(workspaceId, agentId);
    if (!deps.streams.agentsOn(channel).has(agentId)) {
      const departure: Departure = { at: now(), settled: false, cancel: () => {} };
      const board = departures.get(workspaceId) ?? new Map<string, Departure>();
      departures.set(workspaceId, board.set(agentId, departure));
      departure.cancel = schedule(() => {
        departure.settled = true;
        check(workspaceId);
      }, graceMs);
    }
    check(workspaceId);
  };

  const unsubscribe = deps.onEvent((event) => {
    if (event.workspaceId && LEAD_EVENTS.has(event.type)) check(event.workspaceId);
  });

  const sweep = (): void => {
    for (const workspaceId of new Set([...told.keys(), ...departures.keys()])) {
      if (!deps.holds(workspaceId)) {
        told.delete(workspaceId);
        forgetBoard(workspaceId);
        continue;
      }
      for (const [agentId, { at, settled }] of [...(departures.get(workspaceId) ?? [])]) {
        if (settled && now() - at > FORGET_DEPARTURE_MS) forget(workspaceId, agentId);
      }
      check(workspaceId);
    }
  };
  const sweepMs = deps.sweepMs ?? 15_000;
  const timer = sweepMs > 0 ? setInterval(sweep, sweepMs) : null;
  timer?.unref();

  return {
    read(workspaceId) {
      // Another follower may have been told something else: tell it first.
      check(workspaceId);
      const lead = current(workspaceId);
      told.set(workspaceId, pair(lead));
      return lead;
    },
    sweep,
    stop() {
      stopped = true;
      unsubscribe();
      if (timer) clearInterval(timer);
      for (const workspaceId of [...departures.keys()]) forgetBoard(workspaceId);
      told.clear();
    },
  };
}
