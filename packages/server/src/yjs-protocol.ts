import { MSG_PROBE } from '@claude-workspaces/core/ws-probe';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as Y from 'yjs';
import { clientStateIsDead, peekSyncFrame } from './board-sync-gate.ts';
import { type CoreSync, hangUpHeldAgent } from './collab-core-path.ts';
import type { FeedbackWs, LiveDoc } from './doc-store.ts';
import {
  type AwarenessEntry,
  LOCAL_GUEST_SCOPE,
  type PresenceStamp,
  type PresenceUser,
  encodeAwarenessEntries,
  isGuestStamp,
  stampAwarenessUpdate,
} from './presence-identity.ts';
import { captureServerError } from './sentry.ts';
import { refuseSocketWrite } from './socket-write-gate.ts';

/**
 * The y-websocket framing for Bun's native WebSocket. The collab core syncs
 * the doc (`collab-core-path.ts`); this file reads each frame's kind, holds
 * the gates that run before the core, and serves every other kind itself.
 * Framing: messages are Uint8Array with a leading varuint indicating kind.
 *   0 = sync  (see y-protocols/sync)
 *   1 = awareness (see y-protocols/awareness)
 *   2 = reset (server → client; this file, below)
 *   3 = probe (either way; `core/src/ws-probe.ts`)
 *   4 = access (server → client; this file, below)
 *   5 = file conflict (server → client; `file-conflict-frame.ts`)
 */

export const MSG_SYNC = 0;
export const MSG_AWARENESS = 1;
/**
 * "The state you are holding is dead — start over."
 *
 * Sent to a tab whose sync step 1 offers a state vector a rebuilt board doc
 * shares nothing with. Payload-free: there is exactly one thing to say and
 * the client's only useful answer is to drop what it has, so a body would be
 * a field nobody reads.
 *
 * A kind rather than a close code, because closing only makes the same tab
 * reconnect with the same dead doc. A client too old to know this kind
 * ignores it — `ws-client.ts` falls through on an unknown kind — and gets the
 * stale-build notice on the same reconnect instead.
 */
export const MSG_RESET = 2;

/**
 * "This is your role here." Sent once at connect to a socket stamped with
 * access (`share/board-access.ts`): a JSON body `{ role, mode, readOnly }`.
 * A client that does not know the kind ignores it (`ws-client.ts`).
 */
export const MSG_ACCESS = 4;
export { MSG_FILE_CONFLICT } from './file-conflict-frame.ts';

/**
 * Per-connection state attached to the WebSocket. We track the set of
 * Yjs client IDs that have contributed awareness via this specific WS
 * so we only remove those on disconnect — not every peer's awareness.
 */
type WsState = {
  cleanup?: () => void;
  /** clientIDs we've seen incoming awareness from on this ws. */
  knownClientIds: Set<number>;
  /**
   * This connection offered a state vector a rebuilt board doc shares nothing
   * with, so nothing it pushes may be merged.
   *
   * Per CONNECTION, not per doc: another tab on the same board may be
   * perfectly current, and the whole point is to refuse one client's history
   * without refusing anybody else's. Set once, when its step 1 arrives, which
   * is always before the step 2 that answers ours — the client sends step 1
   * from its `open` handler and step 2 only from a later `message`.
   */
  deadState?: boolean;
  /** The name this socket's last state was stamped with: who holds its
   *  client ids, when another socket asks to take one over. */
  presence?: PresenceUser;
};

/** Every open socket and its doc, so a rename can reach the pages already
 *  showing the old name (`restampPerson`). */
const openSockets = new Map<FeedbackWs, LiveDoc>();

/**
 * Put a person's new name on every open socket they proved, and on the
 * states those sockets already announced, so every other page shows it now
 * rather than at the page's next renewal. Each state is re-applied one clock
 * ahead with the socket as its origin, so the socket's own page is not sent
 * its state back; the page's next frame is raised past that clock
 * (`clockFor` below). Returns how many sockets it changed.
 */
export function restampPerson(personId: string, name: string): number {
  let changed = 0;
  for (const [ws, doc] of openSockets) {
    const stamp = ws.data.presenceUser;
    if (!stamp || isGuestStamp(stamp) || stamp.id !== personId) continue;
    ws.data.presenceUser = { ...stamp, name };
    const st = state(ws);
    if (st.presence) st.presence = { ...st.presence, name };
    const states = doc.awareness.getStates();
    const entries: AwarenessEntry[] = [];
    for (const id of st.knownClientIds) {
      const cur = states.get(id) as { user?: Record<string, unknown> } | undefined;
      if (!cur) continue;
      entries.push({
        clientId: id,
        clock: (doc.awareness.meta.get(id)?.clock ?? 0) + 1,
        json: JSON.stringify({ ...cur, user: { ...cur.user, name } }),
      });
    }
    if (entries.length > 0) {
      awarenessProtocol.applyAwarenessUpdate(doc.awareness, encodeAwarenessEntries(entries), ws);
    }
    changed++;
  }
  return changed;
}

function state(ws: FeedbackWs): WsState {
  const typed = ws as FeedbackWs & { _state?: WsState };
  if (!typed._state) typed._state = { knownClientIds: new Set() };
  return typed._state;
}

/**
 * The name this connection's presence announces (`user.name` in its
 * awareness state), or undefined. The server set it: `onMessage` stamps
 * every state a socket sends with that socket's `presenceUser`
 * (`presence-identity.ts`). Read by `edit-sessions.ts` for a socket that
 * proved no identity.
 */
export function announcedNameOf(doc: LiveDoc, ws: FeedbackWs): string | undefined {
  const states = doc.peekAwareness()?.getStates();
  if (!states) return undefined;
  for (const id of state(ws).knownClientIds) {
    const user = (states.get(id) as { user?: { name?: unknown } } | undefined)?.user;
    if (typeof user?.name === 'string' && user.name.trim() !== '') return user.name.trim();
  }
  return undefined;
}

/** The rule this socket's states are stamped with. A socket its upgrade
 *  stamped nothing on is a guest — fail closed. */
const FALLBACK_STAMP: PresenceStamp = { kind: 'guest', verified: false, scope: LOCAL_GUEST_SCOPE };
function stampOf(ws: FeedbackWs): PresenceStamp {
  return ws.data.presenceUser ?? FALLBACK_STAMP;
}

/**
 * Whether `ws` may carry an entry for `clientId`, stamped `user` (null for a
 * removal). Never the server's own slot. A client id another open socket
 * holds may be taken over only when:
 *  - its state is gone, so nobody is using it;
 *  - both sockets are the same person: y-websocket keeps one client id across
 *    a reconnect, and the old socket may sit half-open for minutes.
 * Accepted ids are added to `accepted`; the caller moves them to `ws`.
 */
function carryRule(
  doc: LiveDoc,
  ws: FeedbackWs,
  accepted: Set<number>,
): (clientId: number, user: PresenceUser | null) => boolean {
  return (clientId, user) => {
    if (clientId === doc.awareness.clientID) return false;
    const mine = user ?? state(ws).presence;
    const live = doc.awareness.getStates().has(clientId);
    for (const peer of doc.conns) {
      if (peer === ws || !state(peer).knownClientIds.has(clientId)) continue;
      if (!live) continue;
      const held = state(peer).presence;
      if (held === undefined || mine === undefined || held.id !== mine.id) return false;
    }
    accepted.add(clientId);
    if (user) state(ws).presence = user;
    return true;
  };
}

/** Forget a removed client id on every socket, so a state the outdated
 *  sweep dropped does not stay pinned to a socket that went quiet. */
function forgetRemoved(doc: LiveDoc, removed: number[]): void {
  if (removed.length === 0) return;
  for (const peer of doc.conns) {
    const known = state(peer).knownClientIds;
    for (const id of removed) known.delete(id);
  }
}

/**
 * One presence broadcaster per doc (not per connection): each awareness
 * change goes to every connection except the one it came from. The doc's own
 * changes reach a socket from its core room (`collab-core-path.ts`).
 */
const docBroadcasters = new WeakMap<LiveDoc, () => void>();

function ensureBroadcaster(doc: LiveDoc): void {
  if (docBroadcasters.has(doc)) return;
  const onAwareness = (
    { added, updated, removed }: { added: number[]; updated: number[]; removed: number[] },
    origin: unknown,
  ) => {
    forgetRemoved(doc, removed);
    const ids = [...added, ...updated, ...removed];
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MSG_AWARENESS);
    encoding.writeVarUint8Array(enc, awarenessProtocol.encodeAwarenessUpdate(doc.awareness, ids));
    const payload = encoding.toUint8Array(enc);
    for (const peer of doc.conns) {
      if (peer === origin) continue;
      try {
        peer.sendBinary(payload, true);
      } catch (e) {
        console.error('[ws] awareness send failed', e);
      }
    }
  };
  doc.awareness.on('update', onAwareness);
  // Keep the handlers alive for the life of the server; docs are long-lived.
  docBroadcasters.set(doc, () => doc.awareness.off('update', onAwareness));
}

/** What a socket the core refused is closed with. The page reconnects on it,
 *  as on any close (`ws-client.ts`), so it is never left open and unsynced. */
const SYNC_REFUSED = 1011;

export function onOpen(doc: LiveDoc, ws: FeedbackWs, core: CoreSync): void {
  // Catches a comment held between the upgrade's check and this open.
  if (hangUpHeldAgent(doc, ws)) return;
  ensureBroadcaster(doc);
  // Sends sync step 1: the client is asked for updates it has that we don't.
  if (!core.open(ws, doc)) {
    ws.close(SYNC_REFUSED, 'sync refused');
    return;
  }
  doc.conns.add(ws);
  openSockets.set(ws, doc);

  // The person's role on this board, before anything else they could act on.
  if (ws.data.access) {
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MSG_ACCESS);
    encoding.writeVarString(
      enc,
      JSON.stringify({
        role: ws.data.access.role,
        mode: ws.data.access.mode(),
        readOnly: ws.data.readOnly === true,
      }),
    );
    ws.sendBinary(encoding.toUint8Array(enc), true);
  }

  // send current awareness state
  const states = doc.awareness.getStates();
  if (states.size > 0) {
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MSG_AWARENESS);
    encoding.writeVarUint8Array(
      enc,
      awarenessProtocol.encodeAwarenessUpdate(doc.awareness, Array.from(states.keys())),
    );
    ws.sendBinary(encoding.toUint8Array(enc), true);
  }

  state(ws).cleanup = () => {
    const { knownClientIds } = state(ws);
    if (knownClientIds.size > 0) {
      awarenessProtocol.removeAwarenessStates(doc.awareness, Array.from(knownClientIds), ws);
    }
    doc.conns.delete(ws);
    openSockets.delete(ws);
  };
}

/**
 * The board-doc gate: mark a connection whose state is dead, and drop what it
 * tries to push afterwards. Returns true when the frame must not be handled.
 *
 * Step 1 is never dropped — the client still gets its step 2 and paints
 * current content while it reloads. What is dropped is the step 2 and the
 * updates, which is precisely the 5 MB of history the doc just shed. See
 * board-sync-gate.ts for why this is a `ws:`-only judgement.
 */
function refuseDeadState(doc: LiveDoc, ws: FeedbackWs, data: Uint8Array): boolean {
  const parsed = peekSyncFrame(data);
  if (parsed === null) return false;
  if (parsed.stateVector !== null) {
    if (
      clientStateIsDead({
        docId: doc.docId,
        clientStateVector: parsed.stateVector,
        docStateVector: Y.encodeStateVector(doc.ydoc),
      })
    ) {
      state(ws).deadState = true;
      console.log(`[ws] ${doc.docId}: a client's state shares nothing with this doc; reset`);
      sendReset(ws);
    }
    return false;
  }
  return state(ws).deadState === true;
}

/** Tell the client to drop what it holds (`MSG_RESET`). */
function sendReset(ws: FeedbackWs): void {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MSG_RESET);
  try {
    ws.sendBinary(encoding.toUint8Array(enc), true);
  } catch (e) {
    console.error('[ws] reset send failed', e);
  }
}

export function onMessage(doc: LiveDoc, ws: FeedbackWs, data: Uint8Array, core: CoreSync): void {
  if (hangUpHeldAgent(doc, ws)) return;
  try {
    const dec = decoding.createDecoder(data);
    const kind = decoding.readVarUint(dec);
    const enc = encoding.createEncoder();
    switch (kind) {
      case MSG_SYNC: {
        // A presence-only socket syncs an empty doc as a viewer
        // (`collab-core-path.ts`), so neither gate has anything to judge.
        if (!ws.data.presenceOnly) {
          if (refuseDeadState(doc, ws, data)) return;
          // The role gate (`socket-write-gate.ts`): a write the socket's role
          // does not allow is dropped under enforce and logged under
          // report-only. A dropped frame leaves the client holding items the
          // doc never took, so it is told to drop its state rather than
          // diverge in silence. The board reloads on it; a page that does not
          // handle the kind ignores it, as for a rebuilt doc.
          //
          // A read-only socket is not judged here: the core answers its step
          // 1, which is the read, and drops everything else it sends.
          if (
            !ws.data.readOnly &&
            refuseSocketWrite(ws, doc.docId, doc.ydoc, ws.data.access, data)
          ) {
            sendReset(ws);
            return;
          }
        }
        core.receive(ws, data);
        return;
      }
      case MSG_AWARENESS: {
        // The server sets the name: every state gets this socket's stamp, and
        // an entry for another socket's client id or the server's own is
        // dropped (`presence-identity.ts`).
        const accepted = new Set<number>();
        const payload = stampAwarenessUpdate(decoding.readVarUint8Array(dec), {
          stamp: stampOf(ws),
          mayCarry: carryRule(doc, ws, accepted),
          clockFor: (id, clock) => Math.max(clock, (doc.awareness.meta.get(id)?.clock ?? -1) + 1),
        });
        if (payload === null) return;
        awarenessProtocol.applyAwarenessUpdate(doc.awareness, payload, ws);
        // Track which client IDs this ws is contributing so disconnect only
        // removes *their* awareness states, not every peer's. A taken-over id
        // leaves the socket that held it, so that socket's close keeps it.
        const live = doc.awareness.getStates();
        const own = state(ws).knownClientIds;
        for (const id of accepted) {
          for (const peer of doc.conns) if (peer !== ws) state(peer).knownClientIds.delete(id);
          if (live.has(id)) own.add(id);
        }
        return;
      }
      case MSG_PROBE: {
        encoding.writeVarUint(enc, MSG_PROBE);
        ws.sendBinary(encoding.toUint8Array(enc), true);
        return;
      }
      default:
        console.warn('[ws] unknown message kind', kind);
    }
  } catch (err) {
    console.error('[ws] message handler error:', err);
    // The sync flow's error path — a genuine desync/protocol bug, not the
    // expected-on-disconnect send failures above (those stay off Sentry on
    // purpose; a peer closing mid-broadcast would otherwise spam it). No
    // docId, no content — a sync protocol error doesn't need either to be
    // actionable.
    captureServerError(err, { phase: 'ws.message' });
  }
}

export function onClose(ws: FeedbackWs, core: CoreSync): void {
  state(ws).cleanup?.();
  core.close(ws);
}
