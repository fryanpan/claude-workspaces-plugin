import type { User, WriteVia } from '@claude-workspaces/core';
/**
 * ── Socket handlers: what an open connection DOES ──
 *
 * A19's partner, and the last slice of the `server.ts` split. A19 moved the
 * decision that a socket may open and the stamp it carries;  this is the
 * trio Bun then calls for the life of that connection. Bun routes every
 * upgraded path into ONE `open` / `message` / `close`, so the first thing
 * each of them does is read back the `kind` the upgrade attached — which is
 * why these three and `routes/upgrade-stream.ts` are two halves of one contract and
 * neither reads correctly without the other.
 *
 * ── Nothing here is snapshotted ──
 *
 * The context holds three LIVE stores, not values read out of them. A doc
 * is looked up per frame (`docStore.get(ws.data.docId)`), because `ws.data.docId`
 * is re-resolved on every message for the reason the `/y/` upgrade documents,
 * and because a doc can be created, evicted or rehydrated while a socket is
 * open. The meeting relay's session map and the bot relay's token registry
 * are the same: per-connection state that must be read at call time. Hoisting
 * any of it to factory time would bind every socket this server ever opens to
 * the state that existed when it booted.
 *
 * ── The synchronous close is load-bearing ──
 *
 * `close` is NOT async, and must not become async. `createServer`'s shutdown
 * calls `server.stop(true)`, which force-closes every open connection and
 * fires this handler SYNCHRONOUSLY inside that call — before
 * `meetingRelay.dispose()`, before `taskStore.stop()`, before `docStore.flush()`.
 * Those handlers write: a meeting flushes its last sentence into the doc. They
 * run there precisely so the subsystems that receive those writes are still
 * live. An `async close` would return a promise nothing awaits, and the writes
 * would land after the stores they need had already been flushed and stopped,
 * or not at all. The ordering inside the drain is `createServer`'s to keep;
 * the synchronous shape of this handler is this file's.
 */
import type { WebSocketHandler } from 'bun';
import type { Awareness } from 'y-protocols/awareness';
import type { AppSocketLink } from './app-socket-link.ts';
import type { AppStateRelay } from './app-state/relay.ts';
import type { AppVoiceRelay } from './app-voice/relay.ts';
import type { CoreSync } from './collab-core-path.ts';
import { openSockets, recentSound } from './connection-counts.ts';
import { type DocStore, type FeedbackWs } from './doc-store.ts';
import type { SocketEditor } from './edit-sessions.ts';
import type { MeetingRelay } from './meeting-protocol.ts';
import type { PresenceStamp } from './presence-identity.ts';
import type { RecallMeetingRelay } from './recall-meeting.ts';
import type { SocketAccess } from './share/board-access.ts';
import type { SpokenReplyRelay } from './spoken-reply/relay.ts';
import type { VoiceFeedbackRelay } from './voice-feedback-relay.ts';
import { onClose, onMessage, onOpen } from './yjs-protocol.ts';

/** What the socket handlers read. All three are live stores, read at call
 *  time — see the note above on why none of it may be snapshotted. */
export interface SocketHandlersContext {
  /** Doc store. The doc for a frame is looked up per frame, never held. */
  docStore: DocStore;
  /** Live meeting sessions, keyed by socket. */
  meetingRelay: MeetingRelay;
  /** The bot relay's per-bot token registry. */
  recallRelay: RecallMeetingRelay;
  /** Voice feedback sessions, keyed by socket. */
  voiceRelay: VoiceFeedbackRelay;
  /** The board mic's spoken-reply sessions, keyed by socket. */
  spokenRelay: SpokenReplyRelay;
  /** A mock's or app's own voice sessions, keyed by socket. */
  appVoiceRelay: AppVoiceRelay;
  /** Every open app state socket, by doc (`app-state/relay.ts`). */
  appStateRelay: AppStateRelay;
  /** The collab core's sync, for sockets stamped `core` (`collab-core-path.ts`). */
  core?: CoreSync;
  /** A board room opened: where its agents last pointed (`agent-spots.ts`). */
  onBoardRoomOpen?: (workspaceId: string, awareness: Awareness) => void;
  /** Called once, when this process's first doc or board editing socket
   *  opens — the reconnect end of a restart's gap (`server-starts.ts`). */
  onFirstClientSocket?: (at: number) => void;
}

/**
 * What an upgrade attaches to a socket, for every socket this server opens.
 *
 * `kind` is what the ONE websocket handler branches on: Bun routes every
 * upgraded path into the same `open`/`message`/`close`, so the audio socket
 * and the editing socket are told apart by what the upgrade attached. Absent
 * means the editing socket, which is every upgrade that predates meetings.
 *
 * `shareId` and `readOnly` are named here rather than passed as excess
 * properties, so the two upgrades that set them are type-checked against the
 * fields the handlers read (`WsCtx` in doc-store.ts, `MeetingClient` in
 * meeting-protocol.ts).
 *
 * It lives beside the handlers that READ it back rather than with the three
 * blocks in `routes/upgrade-stream.ts` that construct it. Those blocks are
 * routes; these handlers are not, and a non-route module may not import out
 * of `routes/`. Reading it here is also the better reason: `kind` exists for
 * the branch immediately below, and the two halves of this contract are
 * type-checked against each other either way. `server.ts` imports it for
 * `Bun.serve<UpgradeData>`.
 */
/**
 * Every kind of socket this server opens. A const list rather than a bare
 * union so `test/role-rules-complete.test.ts` can read it at run time: each
 * kind needs a rule in `socket-role-rules.ts`.
 */
export const SOCKET_KINDS = [
  'yjs',
  'audio',
  'recall',
  'voice',
  'spoken',
  'app-voice',
  'app',
  'app-state',
] as const;
export type SocketKind = (typeof SOCKET_KINDS)[number];

/** The kinds whose binary frames are audio. */
const isSoundKind = (kind: SocketKind | undefined): kind is SocketKind =>
  kind === 'audio' || kind === 'voice' || kind === 'spoken' || kind === 'app-voice';

export type UpgradeData = {
  docId: string;
  kind?: SocketKind;
  /** The board a voice socket was addressed under — its clips' URLs need it. */
  workspaceId?: string;
  token?: string;
  shareId?: string;
  shareMember?: string;
  readOnly?: boolean;
  presenceOnly?: boolean;
  widgetDoorGrant?: { token: string; origin: string };
  editor?: SocketEditor;
  /** The person's access on the board (`share/board-access.ts`). */
  access?: SocketAccess;
  /** The collab core serves this socket's sync (`collab-core-switch.ts`). */
  core?: boolean;
  /** An agent's board token opened this socket: it never hears held comments. */
  agent?: boolean;
  /** Who peers see this socket's presence as (`presence-identity.ts`). */
  presenceUser?: PresenceStamp;
  /** A voice socket's proven speaker, and its mark when a mock relayed it —
   *  what the notes the server writes after the page has gone carry. */
  author?: User | null;
  /** A spoken-reply socket whose person proof names the owner — never a
   *  display name or a body's claim (`spoken-reply/meeting-ask.ts`). */
  ownerProven?: boolean;
  via?: WriteVia;
  /** An attached app's socket: the connection to its dev server, already
   *  open when the upgrade ran (`app-socket-link.ts`). */
  appLink?: AppSocketLink;
  /** An app state socket's viewer, as its token names them. */
  appViewer?: string;
  /** Whether an app state socket's writes are applied (`app-state/gate.ts`). */
  canWrite?: boolean;
  /** An app state socket's viewer's access re-read now (`app-state/relay.ts`). */
  stillMayWrite?: () => boolean;
};

/**
 * The `websocket` half of `Bun.serve`, for the sockets `routes/upgrade-stream.ts`
 * opened.
 *
 * Returned as one object rather than three functions because Bun takes it as
 * one, and because `perMessageDeflate` belongs with the handlers it applies
 * to — it is a property of what these sockets do with their frames, and its
 * measurement is about the very frame `open` sends first.
 */
export function createSocketHandlers(ctx: SocketHandlersContext): WebSocketHandler<UpgradeData> {
  const { docStore, meetingRelay, recallRelay, voiceRelay, spokenRelay, appVoiceRelay } = ctx;
  const { appStateRelay } = ctx;
  let firstClientSocketSeen = false;

  return {
    // Yjs sync step 2 hands a fresh tab the WHOLE doc state in one binary
    // frame. Measured over the live board's persisted state on
    // 2026-08-29: 1,264,566 bytes, deflating to 431,733 — 2.9×, or 813 KB
    // this server stops sending on every board open, every tab, every
    // reconnect. Every browser offers the extension already; the server
    // only had to accept it and ask for compression per send.
    //
    // How much WALL TIME that buys is a property of the reader's link, and
    // this repo has no trustworthy measurement of Bryan's — so the claim
    // here is the byte count, which is measured, and not a number of
    // seconds, which would not be. Audio frames are opaque and already
    // codec-compressed; they do not shrink, and the cost is one deflate
    // context per socket.
    perMessageDeflate: true,
    open(ws) {
      openSockets.opened(ws.data.kind ?? 'yjs');
      if (ws.data.kind === 'recall') return;
      if (ws.data.kind === 'app') {
        // In no doc's `conns`, so a revoked share reaches it only from here.
        docStore.fanout.trackShareSocket(ws);
        ws.data.appLink?.attach(ws);
        return;
      }
      if (ws.data.kind === 'spoken') {
        // Tracked for the reason the voice socket is: it spends an engine
        // while open and joins no doc's `conns`.
        docStore.fanout.trackShareSocket(ws);
        spokenRelay.onOpen(ws);
        return;
      }
      if (ws.data.kind === 'app-voice') {
        // Tracked for the spoken socket's reason, so a door socket whose
        // board token dies is hung up by the sweep.
        docStore.fanout.trackShareSocket(ws);
        appVoiceRelay.onOpen(ws);
        return;
      }
      if (ws.data.kind === 'app-state') {
        // In no doc's `conns`: tracked so a revoked share or a member taken
        // off the board is hung up by the sweep, as the app's socket is.
        docStore.fanout.trackShareSocket(ws);
        appStateRelay.onOpen(ws);
        return;
      }
      if (ws.data.kind === 'voice') {
        // In no doc's `conns`, so the sweeps can only reach it if it is
        // handed to them here — the same reason the audio socket is tracked
        // below. A socket carrying no grant and no share is not tracked.
        docStore.fanout.trackShareSocket(ws);
        return;
      }
      if (ws.data.kind === 'audio') {
        // Before the relay, because the relay's own bookkeeping is a
        // WeakMap nothing can enumerate: this is what makes the socket
        // reachable by the share sweeps in `doc-store.ts`. A socket carrying
        // neither stamp — the owner's — is not tracked at all.
        docStore.fanout.trackShareSocket(ws);
        meetingRelay.onOpen(ws);
        return;
      }
      const typed = ws as unknown as FeedbackWs;
      const doc = docStore.get(typed.data.docId);
      if (!doc) {
        ws.close(1008, 'no doc');
        return;
      }
      if (typed.data.docId.startsWith('ws:')) {
        ctx.onBoardRoomOpen?.(typed.data.docId.slice(3), doc.awareness);
      }
      onOpen(doc, typed, ctx.core);
      docStore.notePageOpened(doc);
      if (!firstClientSocketSeen) {
        firstClientSocketSeen = true;
        ctx.onFirstClientSocket?.(Date.now());
      }
    },
    message(ws, message) {
      // Only sound sockets take binary; the rest is Yjs or an app's own frames.
      if (typeof message !== 'string' && isSoundKind(ws.data.kind)) recentSound.heard(ws.data.kind);
      if (ws.data.kind === 'recall') {
        // Text only. Recall's realtime transcript events are JSON frames;
        // this endpoint subscribes no binary media, so a binary frame here
        // is not ours to interpret.
        if (typeof message === 'string' && ws.data.token) {
          recallRelay.onSocketText(ws.data.token, message);
        }
        return;
      }
      if (ws.data.kind === 'app') {
        // A reader may watch the app reload; only a writer may speak to it.
        if (!ws.data.readOnly) ws.data.appLink?.fromClient(message);
        return;
      }
      if (ws.data.kind === 'spoken') {
        if (typeof message === 'string') spokenRelay.onText(ws, message);
        else {
          // Copied: the session may hold it while its listener connects.
          const buf = message as unknown as ArrayBufferView;
          spokenRelay.onAudio(
            ws,
            new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)),
          );
        }
        return;
      }
      if (ws.data.kind === 'app-voice') {
        if (typeof message === 'string') appVoiceRelay.onText(ws, message);
        else {
          // Copied: the session holds it while its listener connects.
          const buf = message as unknown as ArrayBufferView;
          appVoiceRelay.onAudio(
            ws,
            new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)),
          );
        }
        return;
      }
      if (ws.data.kind === 'app-state') {
        if (typeof message === 'string') appStateRelay.onText(ws, message);
        return;
      }
      if (ws.data.kind === 'voice') {
        if (typeof message === 'string') voiceRelay.onText(ws, message);
        else {
          // Copied for the reason the audio socket's frames are below.
          const buf = message as unknown as ArrayBufferView;
          voiceRelay.onAudio(
            ws,
            new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)),
          );
        }
        return;
      }
      if (ws.data.kind === 'audio') {
        if (typeof message === 'string') {
          meetingRelay.onText(ws, message);
          return;
        }
        const buf = message as unknown as ArrayBufferView;
        // COPIED, unlike the yjs path below: audio can be held in the
        // relay's pending queue across the handshake, and Bun is free to
        // reuse the receive buffer the moment this returns.
        meetingRelay.onAudio(
          ws,
          new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)),
        );
        return;
      }
      const typed = ws as unknown as FeedbackWs;
      const doc = docStore.get(typed.data.docId);
      if (!doc) return;
      let data: Uint8Array;
      if (typeof message === 'string') {
        data = new TextEncoder().encode(message);
      } else {
        // Bun's Buffer extends Uint8Array; copy to plain Uint8Array for y-protocols
        const buf = message as unknown as ArrayBufferView;
        data = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      }
      onMessage(doc, typed, data, ctx.core);
    },
    close(ws, code, reason) {
      openSockets.closed(ws.data.kind ?? 'yjs');
      if (ws.data.kind === 'recall') {
        // NOT the end of the meeting — see RecallMeetingRelay.onSocketClose.
        if (ws.data.token) recallRelay.onSocketClose(ws.data.token);
        return;
      }
      if (ws.data.kind === 'app') {
        docStore.fanout.untrackShareSocket(ws);
        ws.data.appLink?.clientClosed(code, reason);
        return;
      }
      if (ws.data.kind === 'spoken') {
        docStore.fanout.untrackShareSocket(ws);
        spokenRelay.onClose(ws, code);
        return;
      }
      if (ws.data.kind === 'app-voice') {
        docStore.fanout.untrackShareSocket(ws);
        appVoiceRelay.onClose(ws);
        return;
      }
      if (ws.data.kind === 'app-state') {
        docStore.fanout.untrackShareSocket(ws);
        appStateRelay.onClose(ws);
        return;
      }
      if (ws.data.kind === 'voice') {
        docStore.fanout.untrackShareSocket(ws);
        voiceRelay.onClose(ws, code);
        return;
      }
      if (ws.data.kind === 'audio') {
        docStore.fanout.untrackShareSocket(ws);
        // The code and the peer's reason are the ONLY evidence that tells a
        // tab closing from a network that went away, and the relay's log is
        // where a run of drops is read back. Nothing else on this server sees
        // them, so they are passed straight through rather than summarised.
        meetingRelay.onClose(ws, code, reason);
        return;
      }
      onClose(ws as unknown as FeedbackWs, ctx.core);
      // While open, the connection itself holds the doc; the week-long
      // window counts from here (`doc-residency.ts`).
      docStore.notePersonLeft((ws as unknown as FeedbackWs).data.docId);
    },
  };
}
