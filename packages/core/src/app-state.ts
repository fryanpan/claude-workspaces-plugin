/**
 * An attached app's shared state and each viewer's own view: the wire
 * between a page the board frames and the server's
 * `WS /workspaces/<ws>/docs/<docId>/app-state`, and between the frame and the
 * host page holding it.
 *
 * In `core` because three ends read it: the client a page loads with one
 * script tag (`widget/src/app-state/`), the server's socket
 * (`server/src/app-state/`), and the host page's presence
 * (`workspaces-app/src/presence/mock-presence.ts`).
 *
 * Two kinds of state, kept apart on purpose:
 *
 * - **Shared state** is the app's data that people and agents change: a note
 *   pin, a layer, how a tool works. It lives in the app doc's Y.Doc as one
 *   component's state (`APP_STATE_COMPONENT`, `mdx-component-state.ts`), so an
 *   agent reads and writes it with `get_component_state` and
 *   `set_component_state`, and every open copy gets the change. The frame
 *   never loads Yjs: it sends `set`, `push` and `delete` as JSON and is sent
 *   the whole state after each change.
 * - **A view** is one viewer's own: where they are, how far zoomed, which
 *   layers they show. It never reaches the server's doc. The frame hands it
 *   to the host page, which puts it on the viewer's presence spot, so a
 *   follower's frame is shown it (`app.on('show')`).
 */
import type { StatePath } from './mdx-component-runtime.ts';

/** How the server splits a state path, so a page reads where it writes. */
export { segments as stateSegments } from './component-state-rules.ts';

/** The socket's last path segment, under a doc's address. */
export const APP_STATE_VERB = 'app-state';

/** The query parameter the socket's token travels in. */
export const APP_STATE_TOKEN_PARAM = 'token';

/** The attribute on the `<script type="application/json">` the server writes
 *  into a frame that loads the client. */
export const APP_STATE_SEED_ATTR = 'data-cw-app-state';

/** The client's file under `/widget/`. A page names it to be given a seed. */
export const APP_STATE_CLIENT_FILE = 'app-state.js';

/** The component id the app's shared state is kept under in its doc. An
 *  agent passes it to `get_component_state` and `set_component_state`. */
export const APP_STATE_COMPONENT = 'app';

/** The largest view a viewer may announce, as JSON. */
export const APP_VIEW_MAX_BYTES = 2048;

/** The socket closed because the doc it names is gone. */
export const APP_STATE_CLOSE_GONE = 4004;

/** Who is looking at the app, as the server decided when it served the frame. */
export interface AppViewer {
  id: string;
  name: string;
  /** `edit` changes the shared state; `view` only reads it. */
  role: 'edit' | 'view';
  canWrite: boolean;
}

/** What the server writes into the frame for the client to read. */
export interface AppStateSeed {
  /** `/workspaces/<ws>/docs/<docId>/app-state`. */
  socket: string;
  token: string;
  /** ms epoch the token stops opening the socket. */
  expiresAt: number;
  viewer: AppViewer;
}

export type AppStateClientMessage =
  | { type: 'set'; path: StatePath; value: unknown; id?: string }
  | { type: 'push'; path: StatePath; value: unknown; id?: string }
  | { type: 'delete'; path: StatePath; id?: string };

export type AppStateErrorCode = 'bad_message' | 'read_only' | 'refused';

export type AppStateServerMessage =
  /** On open: the state as it stands, and whether this socket's writes are
   *  applied. The server decides that again at the upgrade, against the
   *  viewer's membership as it is now, so it can be false for a token that
   *  says `edit`. */
  | { type: 'ready'; state: Record<string, unknown>; canWrite: boolean }
  /** The whole state, after any change by anyone. */
  | { type: 'state'; state: Record<string, unknown> }
  /** A write of this socket's was applied. */
  | { type: 'ok'; id: string }
  /** A fresh token for the next connection; the open socket needs none. */
  | { type: 'token'; token: string; expiresAt: number }
  | { type: 'error'; code: AppStateErrorCode; message: string; id?: string };

const ID = /^[\w.:-]{1,64}$/;
const idOf = (v: unknown): { id?: string } =>
  typeof v === 'string' && ID.test(v) ? { id: v } : {};

function pathOf(v: unknown): StatePath | null {
  if (typeof v === 'string' && v.length > 0 && v.length <= 512) return v;
  if (
    Array.isArray(v) &&
    v.length > 0 &&
    v.length <= 16 &&
    v.every((p) => (typeof p === 'string' && p.length <= 128) || Number.isInteger(p))
  ) {
    return v as StatePath;
  }
  return null;
}

/** One text frame from the page, or null when it is not one of ours. */
export function parseAppStateClientMessage(raw: string): AppStateClientMessage | null {
  let m: unknown;
  try {
    m = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!m || typeof m !== 'object') return null;
  const o = m as Record<string, unknown>;
  const path = pathOf(o.path);
  if (path === null) return null;
  if (o.type === 'delete') return { type: 'delete', path, ...idOf(o.id) };
  if ((o.type === 'set' || o.type === 'push') && 'value' in o) {
    return { type: o.type, path, value: o.value, ...idOf(o.id) };
  }
  return null;
}

/**
 * A view as a page may announce it: any JSON value up to `APP_VIEW_MAX_BYTES`
 * once serialized, returned as a fresh copy, or undefined when it is not one.
 * Presence is whatever a page set, so every reader checks it again.
 */
export function parseAppView(raw: unknown): unknown {
  if (raw === undefined || raw === null) return undefined;
  let json: string;
  try {
    json = JSON.stringify(raw);
  } catch {
    return undefined;
  }
  if (typeof json !== 'string' || new TextEncoder().encode(json).length > APP_VIEW_MAX_BYTES) {
    return undefined;
  }
  return JSON.parse(json) as unknown;
}

/** The seed's JSON, safe inside an inline `<script>`. */
export function appStateSeedJson(seed: AppStateSeed): string {
  return JSON.stringify(seed).replace(/</g, '\\u003c');
}

function parseViewer(raw: unknown): AppViewer | null {
  const v = raw as Record<string, unknown> | null;
  if (!v || typeof v !== 'object') return null;
  if (typeof v.id !== 'string' || typeof v.name !== 'string') return null;
  if (v.role !== 'edit' && v.role !== 'view') return null;
  return { id: v.id, name: v.name, role: v.role, canWrite: v.role === 'edit' };
}

/** The seed back off the page, or null when it is not one. */
export function parseAppStateSeed(raw: string | null | undefined): AppStateSeed | null {
  if (!raw) return null;
  try {
    const o = JSON.parse(raw) as Record<string, unknown>;
    const viewer = parseViewer(o.viewer);
    if (
      typeof o.socket === 'string' &&
      o.socket.startsWith('/workspaces/') &&
      typeof o.token === 'string' &&
      typeof o.expiresAt === 'number' &&
      viewer
    ) {
      return { socket: o.socket, token: o.token, expiresAt: o.expiresAt, viewer };
    }
  } catch {}
  return null;
}

// --- Between the frame and the host page (postMessage) ---

/** Frame → host: this viewer's view changed. `user` marks a move the viewer
 *  made themselves, the only kind that ends a follow; a move the app made to
 *  show a leader's view, or for any other reason, leaves the follow alone. */
export interface AppViewMessage {
  cw: 'app-view';
  view: unknown;
  user?: boolean;
}

/** Frame → host: the app state client is running in this frame, so the host
 *  may tell it who is on the app. Sent on connect and in answer to
 *  `app-host`. */
export const APP_READY = 'app-ready';
/** Host → frame: a host page that tells an app who is on it is listening. */
export const APP_HOST = 'app-host';

/** Frame → host: follow the person with this presence key, or stop. */
export interface AppFollowMessage {
  cw: 'app-follow';
  key: string | null;
}

/** One person on this app, as the host page tells the frame. */
export interface AppPerson {
  /** The presence key a follow names: `p-<identity>`. */
  key: string;
  name: string;
  color?: string;
  /** The frame's viewer follows this person. */
  followed: boolean;
}

/** Host → frame: who else is on this app now; the frame's own viewer is not listed. */
export interface AppPeopleMessage {
  cw: 'app-people';
  people: AppPerson[];
}

/** Frame → host, a view announcement, or null when the message is not one. */
export function parseAppViewMessage(raw: unknown): { view: unknown; user: boolean } | null {
  const m = raw as Partial<AppViewMessage> | null;
  if (m?.cw !== 'app-view') return null;
  const view = parseAppView(m.view);
  if (view === undefined) return null;
  return { view, user: m.user === true };
}

/** Frame → host, a follow request, or null when the message is not one. */
export function parseAppFollowMessage(raw: unknown): { key: string | null } | null {
  const m = raw as Partial<AppFollowMessage> | null;
  if (m?.cw !== 'app-follow') return null;
  if (m.key === null) return { key: null };
  return typeof m.key === 'string' && /^[pa]-[A-Za-z0-9:_.~@-]{1,200}$/.test(m.key)
    ? { key: m.key }
    : null;
}
