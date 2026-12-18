/**
 * The core's presence hub inside a Cloudflare Durable Object that
 * hibernates: who else has a room open, as JSON text frames on the app's own
 * presence socket.
 *
 * A page sends `{"spot":{...}}`: where it is, in whatever shape the app
 * decides (a view, a selected layer). It is sent back, on every change it
 * may see, `{"here":[{"id","name","spot"}],"role":"edit"}`: everyone else in
 * the room, one entry per person (their most recently active tab), and the
 * reader's own role. Identity and room come from the grant the Worker hands
 * `accept`, never from what the page sends.
 *
 * The hub keeps its people in memory, which a hibernating object loses. So
 * each socket's grant, and the last spot it announced, is its attachment,
 * and a woken instance puts every presence socket back from those. A
 * presence socket's attachment is tagged `kind: 'presence'`, and
 * `createDurableRoom` leaves such sockets alone, so one object can hold a
 * room's doc sockets and its presence sockets together. Feed every
 * `webSocketMessage` and `webSocketClose` to both: each ignores the other's
 * sockets.
 *
 * Types are structural, as in `durable-room.ts`.
 */
import {
  type CollabRole,
  type PresenceConnection,
  type PresenceRate,
  type Principal,
  ROOM_ID,
  createPresenceHub,
} from '../collab/index.ts';
import type { AcceptResult, HibernatingSocket, HibernationContext } from './durable-room.ts';

/** The attachment tag that marks a presence socket. */
export const PRESENCE_KIND = 'presence';

/** What the Worker decided about one presence socket. */
export interface PresenceGrant {
  roomId: string;
  principal: Principal;
  role: CollabRole;
}

/** A spot: what a page says about where it is. A JSON object. */
export type PresenceSpot = Record<string, unknown>;

/** One other person, as a page is sent them. */
export interface PresenceEntry {
  id: string;
  name: string;
  spot: PresenceSpot;
}

/** The frame a page is sent. */
export interface PresenceFrame {
  here: PresenceEntry[];
  role: CollabRole | null;
}

export interface DurablePresenceOptions<WS extends HibernatingSocket> {
  ctx: HibernationContext<WS>;
  /** Per-person update budget. Defaults to the hub's (10 burst, 5 a second). */
  rate?: Partial<PresenceRate>;
  /** The largest spot accepted, as JSON bytes. Default 512, so a grant and
   *  its spot fit the runtime's 2 KiB attachment limit. */
  maxSpotBytes?: number;
}

export interface DurablePresence<WS extends HibernatingSocket> {
  /** Take a presence socket the Worker has already admitted. */
  accept(ws: WS, grant: PresenceGrant): AcceptResult;
  /** `webSocketMessage`. Binary frames and other sockets are ignored. */
  message(ws: WS, data: ArrayBuffer | ArrayBufferView | string): void;
  /** `webSocketClose` / `webSocketError`. Other sockets are ignored. */
  close(ws: WS): void;
  /** Whether `ws` is one of this adapter's presence sockets. */
  owns(ws: WS): boolean;
  /** Close every presence socket of `principalId` with 1008. */
  revoke(principalId: string): number;
  /** Everyone in `roomId` with a spot, as an outside reader sees them. */
  here(roomId: string): PresenceEntry[];
}

interface PresenceAttachment extends PresenceGrant {
  kind: typeof PRESENCE_KIND;
  spot?: PresenceSpot;
  /** When `spot` was announced, ms since the epoch: of a person's tabs, the
   *  one that moved last is the one others see. */
  at?: number;
}

const ROLES: ReadonlySet<string> = new Set(['owner', 'edit', 'comment', 'view']);

/** Whether an attachment marks a presence socket. `createDurableRoom` uses
 *  this to leave those sockets to this adapter. */
export function isPresenceAttachment(value: unknown): boolean {
  return (
    !!value && typeof value === 'object' && (value as { kind?: unknown }).kind === PRESENCE_KIND
  );
}

function attachmentOf(value: unknown): PresenceAttachment | null {
  if (!isPresenceAttachment(value)) return null;
  const a = value as Partial<PresenceAttachment>;
  const p = a.principal as Partial<Principal> | undefined;
  if (typeof a.roomId !== 'string' || !ROOM_ID.test(a.roomId)) return null;
  if (!p || typeof p.id !== 'string' || p.id === '') return null;
  if (typeof a.role !== 'string' || !ROLES.has(a.role)) return null;
  const principal = typeof p.name === 'string' ? { id: p.id, name: p.name } : { id: p.id };
  const spot = a.spot && typeof a.spot === 'object' && !Array.isArray(a.spot) ? a.spot : undefined;
  const at = typeof a.at === 'number' && Number.isFinite(a.at) ? a.at : undefined;
  return {
    kind: PRESENCE_KIND,
    roomId: a.roomId,
    principal,
    role: a.role as CollabRole,
    ...(spot ? { spot } : {}),
    ...(spot && at !== undefined ? { at } : {}),
  };
}

const key = (principalId: string, roomId: string): string => `${principalId}\u0000${roomId}`;

export function createDurablePresence<WS extends HibernatingSocket>(
  opts: DurablePresenceOptions<WS>,
): DurablePresence<WS> {
  const maxBytes = opts.maxSpotBytes ?? 512;
  const roles = new Map<string, CollabRole>();
  const revoked = new Set<string>();
  const sockets = new Map<
    WS,
    { att: PresenceAttachment; conn: PresenceConnection<PresenceSpot> }
  >();

  const roleOf = (who: Principal, roomId: string): CollabRole | null =>
    revoked.has(who.id) ? null : (roles.get(key(who.id, roomId)) ?? null);

  const parseSpot = (raw: unknown): PresenceSpot | null => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    try {
      return new TextEncoder().encode(JSON.stringify(raw)).length <= maxBytes
        ? (raw as PresenceSpot)
        : null;
    } catch {
      return null;
    }
  };

  const hub = createPresenceHub<PresenceSpot>({
    role: roleOf,
    parseSpot,
    // The room is the page: everyone in a room is "here".
    pageOf: () => 'room',
    hasPresence: () => true,
    appWide: false,
    ...(opts.rate ? { rate: opts.rate } : {}),
  });

  const push = (ws: WS): void => {
    const entry = sockets.get(ws);
    if (!entry) return;
    const here = entry.conn.view().here.map((p) => ({ id: p.id, name: p.name, spot: p.spot }));
    const frame: PresenceFrame = { here, role: roleOf(entry.att.principal, entry.att.roomId) };
    try {
      ws.send(JSON.stringify(frame));
    } catch {
      // A socket that died mid-send: its close is on its way.
    }
  };

  const join = (ws: WS, att: PresenceAttachment): AcceptResult => {
    roles.set(key(att.principal.id, att.roomId), att.role);
    const res = hub.join({
      roomId: att.roomId,
      principal: att.principal,
      onChange: () => push(ws),
    });
    if (!res.ok) return { ok: false, error: res.error };
    sockets.set(ws, { att, conn: res.connection });
    // Put back the spot this socket held before the object slept. The rate
    // budget is fresh on a new instance, so this only drops spots for a
    // person with more open tabs than the burst allows.
    if (att.spot) res.connection.update(att.spot);
    return { ok: true };
  };

  const drop = (ws: WS, code?: number, reason?: string): void => {
    const entry = sockets.get(ws);
    sockets.delete(ws);
    entry?.conn.close();
    if (code !== undefined) {
      try {
        ws.close(code, reason);
      } catch {
        // Already closing.
      }
    }
  };

  // A new instance: put back every presence socket the runtime kept open,
  // oldest spot first, so each person's tab that moved last is theirs again.
  const kept: Array<{ ws: WS; att: PresenceAttachment | null }> = [];
  for (const ws of opts.ctx.getWebSockets()) {
    const raw = ws.deserializeAttachment();
    if (!isPresenceAttachment(raw)) continue;
    kept.push({ ws, att: attachmentOf(raw) });
  }
  kept.sort((x, y) => (x.att?.at ?? 0) - (y.att?.at ?? 0));
  for (const { ws, att } of kept) {
    if (!att || !join(ws, att).ok) {
      try {
        ws.close(1008, 'no grant');
      } catch {
        // Already closing.
      }
    }
  }

  return {
    accept(ws, grant) {
      const att = attachmentOf({ ...grant, kind: PRESENCE_KIND });
      if (!att) return { ok: false, error: 'bad-grant' };
      revoked.delete(att.principal.id);
      opts.ctx.acceptWebSocket(ws);
      ws.serializeAttachment(att);
      const res = join(ws, att);
      if (!res.ok) ws.close(1008, res.error);
      return res;
    },
    message(ws, data) {
      if (typeof data !== 'string') return;
      const entry = sockets.get(ws);
      if (!entry || data.length > maxBytes * 2) return;
      let msg: unknown;
      try {
        msg = JSON.parse(data);
      } catch {
        return;
      }
      const spot = (msg as { spot?: unknown } | null)?.spot;
      const result = entry.conn.update(spot);
      if (result === 'applied') {
        const parsed = parseSpot(spot);
        if (parsed) {
          entry.att = { ...entry.att, spot: parsed, at: Date.now() };
          try {
            ws.serializeAttachment(entry.att);
          } catch {
            // The spot still holds in memory; it is lost only to a hibernation.
          }
        }
        push(ws);
      } else if (result === 'revoked') {
        drop(ws, 1008, 'revoked');
      }
    },
    close(ws) {
      drop(ws);
    },
    owns(ws) {
      return sockets.has(ws);
    },
    revoke(principalId) {
      revoked.add(principalId);
      let closed = 0;
      for (const [ws, entry] of [...sockets]) {
        if (entry.att.principal.id !== principalId) continue;
        drop(ws, 1008, 'revoked');
        closed++;
      }
      for (const k of [...roles.keys()]) {
        if (k.startsWith(`${principalId}\u0000`)) roles.delete(k);
      }
      return closed;
    },
    here(roomId) {
      // One entry per person: the spot of their tab that moved last.
      const seen = new Map<string, { entry: PresenceEntry; at: number }>();
      for (const { att } of sockets.values()) {
        if (att.roomId !== roomId || !att.spot) continue;
        const id = att.principal.id;
        const at = att.at ?? 0;
        const prev = seen.get(id);
        if (prev && prev.at > at) continue;
        seen.set(id, { entry: { id, name: att.principal.name ?? id, spot: att.spot }, at });
      }
      return [...seen.values()]
        .map((s) => s.entry)
        .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    },
  };
}
