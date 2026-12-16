/**
 * The sweep that hangs up a socket or stream whose grant lapsed without
 * anyone revoking it: an expired share, a dead widget token, an agent grant
 * whose person left. Runs every minute.
 *
 * Lifted verbatim out of `createServer`, which arms it once the port is bound
 * and clears it in `stop`.
 */
import type { CollabRooms } from './collab-rooms.ts';
import type { DocStore } from './doc-store.ts';
import { collabMembershipEnded } from './share/collab-member-key.ts';
import type { Shares } from './share/shares.ts';
import type { SseBus } from './sse.ts';

export interface ShareSweepContext {
  collabRooms: CollabRooms;
  docStore: DocStore;
  sse: SseBus;
  shares: Shares | null;
  /** Whether a board widget token still grants anything. */
  boardWidgetGrantFor: (token: string, origin: string | null) => unknown;
  agentGrantTokens: { lapsedMemberKeys: () => Iterable<string> };
  collabMemberOf: Parameters<typeof collabMembershipEnded>[0];
}

export function startShareSweep(ctx: ShareSweepContext) {
  const {
    collabRooms,
    docStore,
    sse,
    shares,
    boardWidgetGrantFor,
    agentGrantTokens,
    collabMemberOf,
  } = ctx;
  // A share can also lapse without anyone revoking it. Revocation hangs up
  // immediately (see DELETE /api/share/:id); expiry has no such moment, so
  // sweep. 60s means a lapsed visitor keeps their socket for at most a
  // minute — HTTP already refuses them the whole time, so nothing new is
  // reachable, they just haven't been hung up on yet.
  const SHARE_SWEEP_MS = 60_000;
  /** Exactly what the interval does, named so tests drive the real thing
   *  rather than a re-implementation of it. */
  const sweepDeadShares = (): void => {
    collabRooms.recheck();
    // A tailnet widget door socket is authorized once at its upgrade too, by
    // a board token that expires and that the roster can revoke — and no
    // share is needed for the door, so this half runs without one.
    docStore.fanout.closeSocketsForDeadWidgetGrants(
      (token, origin) => boardWidgetGrantFor(token, origin) !== null,
    );
    // An agent grant whose person left the board or was archived: HTTP
    // already refuses it (`AgentGrantTokens.verify`); this hangs up what it
    // opened while it still held.
    const lapsed = new Set(agentGrantTokens.lapsedMemberKeys());
    if (lapsed.size > 0) {
      docStore.fanout.closeSocketsForShareMembers((k) => lapsed.has(k));
      sse.closeForShareMembers((k) => lapsed.has(k));
    }
    if (!shares) return;
    const isLive = (id: string) => shares.findLive(id) !== null;
    docStore.fanout.closeSocketsForDeadShares(isLive);
    // Websockets aren't the only long-lived grant — an SSE stream is
    // authorized once at open too, and would otherwise keep delivering
    // comments to a visitor whose share has lapsed.
    sse.closeForDeadShares(isLive);
    // A collaboration-hostname visitor carries no shareId — no one share
    // admitted them — so a lapsed share is found by asking their membership
    // again, the question DELETE /api/share/:id asks when one is revoked.
    const ended = collabMembershipEnded(collabMemberOf);
    docStore.fanout.closeSocketsForShareMembers(ended);
    sse.closeForShareMembers(ended);
  };
  // Armed whatever is configured: the widget door's hostname can be discovered
  // after boot (`tailnetHostname` in public-host.ts re-asks Tailscale), and a door socket
  // admitted then still needs this sweep. A pass with nothing open costs a
  // walk over no sockets.
  const shareSweep = setInterval(() => {
    try {
      sweepDeadShares();
    } catch {
      // A sweep failure must never take the server down with it.
    }
  }, SHARE_SWEEP_MS);
  // Never hold the process (or a test runner) open.
  shareSweep.unref?.();

  return { sweepDeadShares, shareSweep };
}
