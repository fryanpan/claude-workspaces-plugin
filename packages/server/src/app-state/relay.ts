/**
 * Every open app state socket, by doc: the server's half of an attached
 * app's shared state (`core/app-state.ts`).
 *
 * The state is one component's (`APP_STATE_COMPONENT`) in the app doc's
 * Y.Doc, so a page's write here and an agent's `set_component_state` land in
 * the same place under the same limits (`applyStateOps`). One deep observer
 * per doc, held while any socket on it is open, sends the whole state to
 * every socket after each change, whoever made it. The frame never loads
 * Yjs, so it is sent JSON.
 *
 * A socket whose `canWrite` is false (decided at the upgrade from its token
 * and its viewer's membership as it is now) has every write refused with
 * `read_only`. The membership is read again before every write and every
 * refresh (`stillMayWrite`), so a member demoted, or a commenter's board
 * switched to enforce, while the socket is open stops writing at once and is
 * sent `ready` again with `canWrite: false`. Each open socket is sent a fresh
 * token for its current role every four minutes, so a page that reconnects
 * after a drop still holds one, and the doc is reached on each refresh, so
 * it stays resident while somebody is looking.
 */
import {
  APP_STATE_CLOSE_GONE,
  APP_STATE_COMPONENT,
  type AppStateServerMessage,
  parseAppStateClientMessage,
} from '@claude-workspaces/core/app-state';
import {
  applyStateOps,
  componentStateMap,
  readComponentState,
} from '@claude-workspaces/core/mdx-component-state';
import type * as Y from 'yjs';
import { tracked } from '../held-sizes.ts';
import { APP_STATE_TOKEN_REFRESH_MS, type AppStateRole } from './token.ts';

/** What the upgrade stamps on an app state socket. */
export interface AppStateSocketData {
  docId: string;
  workspaceId?: string;
  /** The viewer the token names. */
  appViewer?: string;
  /** Whether this socket's writes are applied. */
  canWrite?: boolean;
  /** The viewer's access re-read now: false once they may no longer write. */
  stillMayWrite?: () => boolean;
}

/** The slice of a Bun socket the relay uses. */
export interface AppStateSocket {
  data: AppStateSocketData;
  send(msg: string): unknown;
  close(code?: number, reason?: string): void;
}

export interface AppStateRelayDeps {
  /** The doc's live Y.Doc, reached (so it stays resident), or null when gone. */
  docOf: (docId: string) => Y.Doc | null;
  mint: (
    workspaceId: string,
    docId: string,
    viewer: string,
    role: AppStateRole,
  ) => { token: string; expiresAt: number };
  refreshMs?: number;
}

interface Watched {
  ydoc: Y.Doc;
  sockets: Set<AppStateSocket>;
  stop: () => void;
}

/** The largest message read: the 256 KB component cap plus room for the
 *  envelope and JSON escaping. */
export const APP_STATE_MAX_MESSAGE_CHARS = 300 * 1024;

/** The transaction origin of a page's write, naming its viewer. */
export const appStateOrigin = (viewer: string) => ({ appStateBy: viewer });

export class AppStateRelay {
  private readonly docs = tracked('app-state/relay.docs', new Map<string, Watched>());
  private readonly timers = tracked(
    'app-state/relay.timers',
    new Map<AppStateSocket, ReturnType<typeof setInterval>>(),
  );

  constructor(private readonly deps: AppStateRelayDeps) {}

  /** How many sockets are open on `docId`. For tests and the log. */
  openOn(docId: string): number {
    return this.docs.get(docId)?.sockets.size ?? 0;
  }

  onOpen(ws: AppStateSocket): void {
    const watched = this.watch(ws.data.docId);
    if (!watched) {
      ws.close(APP_STATE_CLOSE_GONE, 'doc not found');
      return;
    }
    watched.sockets.add(ws);
    send(ws, {
      type: 'ready',
      state: readComponentState(watched.ydoc, APP_STATE_COMPONENT),
      canWrite: ws.data.canWrite === true,
    });
    const timer = setInterval(
      () => this.refresh(ws),
      this.deps.refreshMs ?? APP_STATE_TOKEN_REFRESH_MS,
    );
    (timer as { unref?: () => void }).unref?.();
    this.timers.set(ws, timer);
  }

  onText(ws: AppStateSocket, raw: string): void {
    // No write can be larger than the component's cap, so a bigger message is
    // refused unread: parsing many megabytes on the main thread is the cost.
    if (raw.length > APP_STATE_MAX_MESSAGE_CHARS) {
      send(ws, { type: 'error', code: 'refused', message: 'The message is too large.' });
      return;
    }
    const msg = parseAppStateClientMessage(raw);
    if (!msg) {
      send(ws, { type: 'error', code: 'bad_message', message: 'Not a set, push or delete.' });
      return;
    }
    const id = msg.id ? { id: msg.id } : {};
    if (!this.mayWrite(ws)) {
      send(ws, {
        type: 'error',
        code: 'read_only',
        message: "You can look but not change this app. Ask the board's owner for edit access.",
        ...id,
      });
      return;
    }
    const watched = this.watch(ws.data.docId);
    if (!watched) {
      ws.close(APP_STATE_CLOSE_GONE, 'doc not found');
      return;
    }
    const op =
      msg.type === 'delete'
        ? { op: 'delete' as const, path: msg.path }
        : { op: msg.type, path: msg.path, value: msg.value };
    const res = applyStateOps(watched.ydoc, APP_STATE_COMPONENT, [op], {
      origin: appStateOrigin(ws.data.appViewer ?? ''),
    });
    if (!res.ok) {
      send(ws, { type: 'error', code: 'refused', message: res.error, ...id });
      return;
    }
    if (msg.id) send(ws, { type: 'ok', id: msg.id });
  }

  onClose(ws: AppStateSocket): void {
    const timer = this.timers.get(ws);
    if (timer) clearInterval(timer);
    this.timers.delete(ws);
    const watched = this.docs.get(ws.data.docId);
    if (!watched) return;
    watched.sockets.delete(ws);
    if (watched.sockets.size === 0) {
      watched.stop();
      this.docs.delete(ws.data.docId);
    }
  }

  /** The doc's watch, made or moved onto the doc's current Y.Doc: an evicted
   *  and re-hydrated doc is a new Y.Doc, and the old observer hears nothing. */
  private watch(docId: string): Watched | null {
    const ydoc = this.deps.docOf(docId);
    const had = this.docs.get(docId);
    if (!ydoc) return null;
    if (had && had.ydoc === ydoc) return had;
    had?.stop();
    const root = componentStateMap(ydoc, APP_STATE_COMPONENT);
    const sockets = had?.sockets ?? new Set<AppStateSocket>();
    const changed = (): void => {
      const msg = JSON.stringify({
        type: 'state',
        state: readComponentState(ydoc, APP_STATE_COMPONENT),
      } satisfies AppStateServerMessage);
      for (const s of sockets) s.send(msg);
    };
    root.observeDeep(changed);
    const watched: Watched = { ydoc, sockets, stop: () => root.unobserveDeep(changed) };
    this.docs.set(docId, watched);
    // A socket that missed changes on the old Y.Doc is sent the state now.
    if (had) changed();
    return watched;
  }

  /** Whether this socket may write now. A socket whose viewer lost edit since
   *  the upgrade is demoted for good and told, in place, by a fresh `ready`. */
  private mayWrite(ws: AppStateSocket): boolean {
    if (ws.data.canWrite !== true) return false;
    if (ws.data.stillMayWrite?.() !== false) return true;
    ws.data.canWrite = false;
    const watched = this.docs.get(ws.data.docId);
    send(ws, {
      type: 'ready',
      state: watched ? readComponentState(watched.ydoc, APP_STATE_COMPONENT) : {},
      canWrite: false,
    });
    return false;
  }

  private refresh(ws: AppStateSocket): void {
    const { workspaceId, docId, appViewer } = ws.data;
    if (!this.watch(docId)) {
      ws.close(APP_STATE_CLOSE_GONE, 'doc not found');
      return;
    }
    if (!workspaceId || !appViewer) return;
    const role: AppStateRole = this.mayWrite(ws) ? 'edit' : 'view';
    send(ws, { type: 'token', ...this.deps.mint(workspaceId, docId, appViewer, role) });
  }
}

function send(ws: AppStateSocket, msg: AppStateServerMessage): void {
  ws.send(JSON.stringify(msg));
}
