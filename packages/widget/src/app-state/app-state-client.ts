/**
 * The app state client: what an attached app loads with one script tag,
 * `<script src="/widget/app-state.js"></script>`, to share state with every
 * viewer and to keep a view of its own that others can follow.
 *
 * Two halves, kept apart on purpose:
 *
 * - **Shared state** is the doc's (`componentStateMap(ydoc, 'app')`), reached
 *   over `WS …/app-state?token=` with the token the server wrote into this
 *   frame (`server/src/app-state/seed.ts`). Every change by anyone arrives as
 *   the whole state; a write resolves when the server applied it.
 * - **The view** (where this viewer is looking: a map's centre, a tab) is
 *   this viewer's alone. It is never written to the doc: it is said to the
 *   host page (`app-view`), which puts it in this person's presence spot, and
 *   a follower's host page hands it back to its frame as `{cw:'at', view}`,
 *   which this raises as `show`. A view shown before the app listened is
 *   kept (`shown`) and handed to the first `show` listener. Only a view the
 *   viewer chose ends their follow: one set while a `show` runs, or equal to
 *   the view last shown, is the app following, unless `user` says otherwise.
 *
 * The wire is `core/app-state.ts`. The socket and the host page are handed
 * in, so a test drives this without either (`app-state-entry.ts` hands in
 * the real ones).
 */
import {
  APP_HOST,
  APP_READY,
  APP_STATE_CLOSE_GONE,
  APP_STATE_SEED_ATTR,
  APP_STATE_TOKEN_PARAM,
  type AppPerson,
  type AppStateSeed,
  type AppStateServerMessage,
  type AppViewer,
  parseAppStateSeed,
  parseAppView,
  stateSegments,
} from '@claude-workspaces/core/app-state';

export type StatePath = string | readonly (string | number)[];

export interface AppStateEnv {
  WebSocket: new (url: string) => WebSocket;
  location: { protocol: string; host: string };
  /** Reconnect delay. */
  wait?: (ms: number) => Promise<void>;
  /** Post to the host page holding this frame. */
  post: (msg: unknown) => void;
  /** Hear the host page. */
  onHost: (fn: (data: unknown) => void) => void;
}

type Events = {
  state: Record<string, unknown>;
  show: unknown;
  people: AppPerson[];
  error: { code: string; message: string };
  close: undefined;
};

export interface AppState {
  readonly viewer: AppViewer;
  /** Whether this viewer's writes are applied. */
  readonly canWrite: boolean;
  /** The shared state as it stands. */
  readonly state: Record<string, unknown>;
  /** The people on this app, as the host page last said. */
  readonly people: AppPerson[];
  /** The view a leader last showed this viewer, or undefined. */
  readonly shown: unknown;
  get(path?: StatePath): unknown;
  set(path: StatePath, value: unknown): Promise<void>;
  push(path: StatePath, value: unknown): Promise<void>;
  delete(path: StatePath): Promise<void>;
  /** Say where this viewer is looking. `user: true` is a move the viewer made
   *  and ends their follow; `false` is the app's own move. Left out, a view set
   *  while a `show` runs, or equal to the view last shown, is the app's. */
  setView(view: unknown, opts?: { user?: boolean }): void;
  /** Follow the person with this presence key, or stop. */
  follow(key: string | null): void;
  on<E extends keyof Events>(event: E, fn: (v: Events[E]) => void): () => void;
  close(): void;
}

export function readAppStateSeed(doc: Pick<Document, 'querySelector'>): AppStateSeed | null {
  return parseAppStateSeed(doc.querySelector(`script[${APP_STATE_SEED_ATTR}]`)?.textContent);
}

/** The value at a path, split as the server splits it, through own keys only. */
function readAt(root: unknown, path: StatePath | undefined): unknown {
  let at = root;
  for (const key of path === undefined ? [] : stateSegments(path)) {
    if (at === null || typeof at !== 'object' || !Object.hasOwn(at, key)) return undefined;
    at = (at as Record<string, unknown>)[key];
  }
  return at;
}

const RECONNECTS = 5;

export async function connectAppState(seed: AppStateSeed, env: AppStateEnv): Promise<AppState> {
  const listeners = new Map<keyof Events, Set<(v: never) => void>>();
  const emit = <E extends keyof Events>(event: E, v: Events[E]): void => {
    for (const fn of listeners.get(event) ?? []) (fn as (x: Events[E]) => void)(v);
  };
  // The view a leader last showed; `unheard` while no `show` listener has had it.
  let shown: unknown;
  let unheard = false;
  // The view this app last said, said again to a host page that asks: its
  // frame's load may have fired after the app spoke, and cleared it there.
  let said: unknown;
  let showing = false;
  const show = (fn: (v: unknown) => void, view: unknown): void => {
    showing = true;
    try {
      fn(view);
    } finally {
      showing = false;
    }
  };
  const wait = env.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let token = { token: seed.token, expiresAt: seed.expiresAt };
  let ws: WebSocket;
  let closed = false;
  let seq = 0;
  let state: Record<string, unknown> = {};
  let canWrite = false;
  let people: AppPerson[] = [];
  const pending = new Map<string, { resolve: () => void; reject: (e: Error) => void }>();

  const onFrame = (m: AppStateServerMessage): void => {
    switch (m.type) {
      case 'ready':
        canWrite = m.canWrite;
        state = m.state;
        emit('state', state);
        return;
      case 'state':
        state = m.state;
        emit('state', state);
        return;
      case 'token':
        token = { token: m.token, expiresAt: m.expiresAt };
        return;
      case 'ok':
        pending.get(m.id)?.resolve();
        pending.delete(m.id);
        return;
      case 'error':
        if (m.id) {
          pending.get(m.id)?.reject(new Error(m.message));
          pending.delete(m.id);
        }
        emit('error', { code: m.code, message: m.message });
        return;
      default:
        return;
    }
  };

  const open = (): Promise<void> =>
    new Promise((resolve, reject) => {
      const scheme = env.location.protocol === 'https:' ? 'wss' : 'ws';
      const sock = new env.WebSocket(
        `${scheme}://${env.location.host}${seed.socket}?${APP_STATE_TOKEN_PARAM}=${encodeURIComponent(token.token)}`,
      );
      ws = sock;
      let opened = false;
      sock.onmessage = (ev: MessageEvent) => {
        if (typeof ev.data !== 'string') return;
        let m: AppStateServerMessage;
        try {
          m = JSON.parse(ev.data) as AppStateServerMessage;
        } catch {
          return;
        }
        onFrame(m);
        if (m.type === 'ready' && !opened) {
          opened = true;
          resolve();
        }
      };
      sock.onclose = (ev: { code?: number }) => {
        for (const p of pending.values()) p.reject(new Error('The socket closed.'));
        pending.clear();
        if (!opened) {
          reject(new Error('The app state socket was refused.'));
          return;
        }
        if (ev?.code === APP_STATE_CLOSE_GONE) end();
        else if (!closed) void reconnect();
      };
    });

  const reconnect = async (): Promise<void> => {
    for (let i = 0; i < RECONNECTS && !closed; i++) {
      await wait(1000 * 2 ** i);
      if (closed || token.expiresAt <= Date.now()) break;
      try {
        await open();
        env.post({ cw: APP_READY });
        return;
      } catch {}
    }
    end();
  };

  function end(): void {
    if (closed) return;
    closed = true;
    emit('close', undefined);
  }

  const write = (msg: Record<string, unknown>): Promise<void> => {
    if (!canWrite) return Promise.reject(new Error('This app is read-only for you.'));
    const id = `w${++seq}`;
    return new Promise((resolve, reject) => {
      if (ws.readyState !== 1) {
        reject(new Error('The app state socket is not open.'));
        return;
      }
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ ...msg, id }));
    });
  };

  env.onHost((data) => {
    const m = data as { cw?: unknown; view?: unknown; people?: unknown } | null;
    if (m?.cw === APP_HOST) {
      env.post({ cw: APP_READY });
      if (said !== undefined) env.post({ cw: 'app-view', view: said });
    } else if (m?.cw === 'at') {
      const view = parseAppView(m.view);
      if (view === undefined) return;
      shown = view;
      const fns = listeners.get('show');
      unheard = !fns?.size;
      for (const fn of fns ?? []) show(fn as (v: unknown) => void, view);
    } else if (m?.cw === 'app-people' && Array.isArray(m.people)) {
      people = m.people as AppPerson[];
      emit('people', people);
    }
  });

  await open();
  env.post({ cw: APP_READY });

  return {
    viewer: seed.viewer,
    get canWrite() {
      return canWrite;
    },
    get state() {
      return state;
    },
    get people() {
      return people;
    },
    get shown() {
      return shown;
    },
    get: (path) => readAt(state, path),
    set: (path, value) => write({ type: 'set', path, value }),
    push: (path, value) => write({ type: 'push', path, value }),
    delete: (path) => write({ type: 'delete', path }),
    setView(view, opts) {
      const v = parseAppView(view);
      if (v === undefined) return;
      const user =
        opts?.user ??
        !(showing || (shown !== undefined && JSON.stringify(v) === JSON.stringify(shown)));
      said = v;
      env.post({ cw: 'app-view', view: v, ...(user ? { user: true } : {}) });
    },
    follow(key) {
      env.post({ cw: 'app-follow', key });
    },
    on(event, fn) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(fn as (v: never) => void);
      if (event === 'show' && unheard) {
        unheard = false;
        show(fn as (v: unknown) => void, shown);
      }
      return () => set.delete(fn as (v: never) => void);
    },
    close() {
      closed = true;
      ws.close();
      emit('close', undefined);
    },
  };
}
