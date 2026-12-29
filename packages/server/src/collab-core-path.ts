/**
 * The collab core's room host serving every doc and board socket's sync.
 *
 * The core takes the sync half of the socket: the room, the sync step 1 sent
 * at connect, the answers to a page's sync frames, the role gate on writes,
 * and the fan-out of every change to the room's connections. Everything else
 * a socket carries is `yjs-protocol.ts`'s: presence, the access frame, the
 * probe, the board's dead-state reset and the per-frame write gate
 * (`socket-write-gate.ts`), which runs before a frame reaches the core.
 *
 * One doc, one store. The host is built over the doc store's LIVE docs
 * (`docs`, not `storage`): a room syncs the same Y.Doc the store hydrated,
 * and the store persists it to the same `.ydoc` through its doc state store
 * on the same debounce and on shutdown. A second Y.Doc for the same id would
 * diverge from the store's, so the core never loads or saves one here.
 *
 * A room belongs to one Y.Doc, not to a doc id. When the store replaces a
 * doc (a rebuild or a rehydrate), sockets opened afterwards get a room over
 * the new one, while the old room lasts until its sockets are sent away.
 *
 * The socket is each edit's transaction origin, which is what edit
 * attribution (`edit-sessions.ts`) and the doc history read.
 */
import { createHash } from 'node:crypto';
import { YKey } from '@claude-workspaces/core';
import {
  type CollabConnection,
  type CollabRole,
  type Principal,
  type RoomHost,
  createRoomHost,
} from '@claude-workspaces/core/collab';
import * as Y from 'yjs';
import type { CollabRooms } from './collab-rooms.ts';
import type { FeedbackWs, LiveDoc } from './doc-store.ts';
import { heldSizes, tracked } from './held-sizes.ts';

/** Close code for "the doc you were synced to was replaced; reconnect". */
const DOC_REPLACED = 1012;

/** What `openRooms` calls the room every presence-only socket shares. */
export const PRESENCE_ONLY_ROOM = 'presence-only';

/** A doc id in the characters a core room id admits
 *  (`[A-Za-z0-9_-]{1,128}`); doc ids carry `:`, `.` and `~`. A digest, so
 *  every id fits and two ids never share a room. */
export function roomIdOf(docId: string): string {
  return createHash('sha256').update(docId).digest('base64url');
}

/** The principal the core is handed: the socket itself, which the role
 *  function reads. Opaque to the core. */
interface SocketPrincipal extends Principal {
  ws: FeedbackWs;
}

/** The role a socket's upgrade decided. The comment and view roles a
 *  board's access names are judged by the write gate before the core, under
 *  the board's roles mode, so the core sees them as `edit`; a read-only or
 *  presence-only socket is `view`, so the core answers its reads and drops
 *  its writes. */
function roleOfSocket(ws: FeedbackWs): CollabRole {
  return ws.data.readOnly || ws.data.presenceOnly ? 'view' : 'edit';
}

/**
 * Hang up an agent's socket while the doc holds a comment for an editor
 * (`comment-hold.ts`), and say whether it did. Asked when the socket opens,
 * on each frame it sends, and before each frame the core sends it, so no
 * sync frame carries a held comment to an agent.
 */
export function hangUpHeldAgent(doc: LiveDoc, ws: FeedbackWs): boolean {
  if (!ws.data.agent || doc.ydoc.getMap(YKey.heldThreads).size === 0) return false;
  ws.close(4403, 'held comments');
  return true;
}

export interface CollabCorePathOptions {
  /** The store's resident doc for an id, never hydrating one (`DocStore.peek`). */
  getDoc: (docId: string) => LiveDoc | undefined;
  /** Registered so every revoke rechecks this host's connections. */
  rooms: CollabRooms;
}

/** What `yjs-protocol.ts` calls for each socket. */
export interface CoreSync {
  /** Join the socket to the room of `doc`, the store's doc it addressed,
   *  and send the room's sync step 1. False when the core refused it: the
   *  socket syncs nothing and the caller closes it. */
  open(ws: FeedbackWs, doc: LiveDoc): boolean;
  /** One sync frame the socket sent, already past the write gate. */
  receive(ws: FeedbackWs, data: Uint8Array): void;
  /** The socket closed. */
  close(ws: FeedbackWs): void;
}

interface Held {
  connection: CollabConnection;
  docId: string;
  ydoc: Y.Doc;
}

interface OpenRoom {
  docId: string;
  ydoc: Y.Doc;
}

export class CollabCorePath implements CoreSync {
  private readonly host: RoomHost;
  private readonly held = new WeakMap<FeedbackWs, Held>();
  /** Room id → its doc, for the rooms open now. */
  private readonly docOfRoom = tracked('collab-core-path.docOfRoom', new Map<string, OpenRoom>());
  /** Each Y.Doc's room id, so a doc and its replacement never share one. */
  private readonly roomOfDoc = new WeakMap<Y.Doc, string>();
  private roomsNamed = 0;
  /** The doc presence-only sockets sync: always empty, because every one of
   *  them is a `view` connection. */
  private readonly emptyDoc = new Y.Doc();

  constructor(private readonly opts: CollabCorePathOptions) {
    heldSizes.register('collab-core-path.rooms', this, (c) => c.host.openRooms().length);
    this.host = createRoomHost({
      role: (who) => roleOfSocket((who as SocketPrincipal).ws),
      docs: { open: (roomId) => this.docOfRoom.get(roomId)?.ydoc ?? null },
    });
    opts.rooms.register(this.host);
  }

  open(ws: FeedbackWs, doc: LiveDoc): boolean {
    // The store's own id, not the address: an alias and its doc share a room.
    const { docId, ydoc }: OpenRoom = ws.data.presenceOnly
      ? { docId: PRESENCE_ONLY_ROOM, ydoc: this.emptyDoc }
      : doc;
    const roomId = this.roomFor(docId, ydoc);
    this.docOfRoom.set(roomId, { docId, ydoc });
    const principal: SocketPrincipal = { id: `socket:${docId}`, ws };
    const result = this.host.connect({
      roomId,
      principal,
      origin: ws,
      send: (bytes) => {
        if (hangUpHeldAgent(doc, ws)) return;
        try {
          ws.sendBinary(bytes, true);
        } catch (e) {
          console.error('[ws] doc send failed', e);
        }
      },
      onRevoked: () => ws.close(1008, 'revoked'),
    });
    if (!result.ok) {
      console.error(`[ws] ${docId}: the collab core refused a socket (${result.error})`);
      this.forgetIfEmpty(roomId);
      return false;
    }
    this.held.set(ws, { connection: result.connection, docId, ydoc });
    return true;
  }

  receive(ws: FeedbackWs, data: Uint8Array): void {
    const h = this.held.get(ws);
    if (!h) return;
    // The store replaced this doc (a rebuild or a rehydrate): the room still
    // holds the old one, so the socket is sent back to reconnect.
    if (h.ydoc !== this.emptyDoc && this.opts.getDoc(h.docId)?.ydoc !== h.ydoc) {
      this.close(ws);
      ws.close(DOC_REPLACED, 'doc replaced');
      return;
    }
    h.connection.receive(data);
  }

  close(ws: FeedbackWs): void {
    const h = this.held.get(ws);
    if (!h) return;
    this.held.delete(ws);
    h.connection.close();
    this.forgetIfEmpty(h.connection.roomId);
  }

  /** Doc ids of the rooms open now, and `PRESENCE_ONLY_ROOM` while a
   *  presence-only socket is. */
  openRooms(): string[] {
    return this.host.openRooms().map((r) => this.docOfRoom.get(r)?.docId ?? r);
  }

  private roomFor(docId: string, ydoc: Y.Doc): string {
    let room = this.roomOfDoc.get(ydoc);
    if (room === undefined) {
      this.roomsNamed += 1;
      room = `${roomIdOf(docId)}-${this.roomsNamed}`;
      this.roomOfDoc.set(ydoc, room);
    }
    return room;
  }

  private forgetIfEmpty(roomId: string): void {
    if (!this.host.openRooms().includes(roomId)) this.docOfRoom.delete(roomId);
  }
}
