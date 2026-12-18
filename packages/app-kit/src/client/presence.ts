/**
 * A page's half of a presence socket: says where this page is, and hears who
 * else is in the room. Speaks the JSON frames `createDurablePresence` (and
 * the template's `presence.ts`) answer: `{"spot":{...}}` up,
 * `{"here":[{"id","name","spot"}],"role":"edit"}` down.
 *
 * It reconnects as `connectDoc` does, with the same close-code rule: a code
 * from 4400 to 4499 stops it for good. On every open it announces the last
 * spot it was given, so the room hears it again after a reconnect. No DOM:
 * tests run it in Node.
 */
import { type DocClose, type DocUrl, type SyncStatus, isTerminalClose } from './sync.ts';

/** Another person in the room. */
export interface PresencePerson {
  id: string;
  name: string;
  spot: Record<string, unknown>;
}

export interface PresenceOptions {
  /** WebSocket subprotocols, for a token a browser cannot send as a header. */
  protocols?: string[];
  /** Extra handshake headers. Bun honours them; a browser sends its cookies. */
  headers?: Record<string, string>;
  retryMs?: number;
  maxRetryMs?: number;
  /** As `connectDoc`'s: return `false` to stop reconnecting. */
  // biome-ignore lint/suspicious/noConfusingVoidType: a page's `(e) => log(e)` must fit.
  onClose?: (event: DocClose) => boolean | void;
}

export interface PresenceHandle {
  /** Say where this page is. Sent now if open, and again on every reconnect. */
  publish(spot: Record<string, unknown>): void;
  /** Called with everyone else in the room on every change. Returns an
   *  unsubscribe. */
  onChange(fn: (here: PresencePerson[], role: string | null) => void): () => void;
  /** Everyone else, as last heard. */
  here(): PresencePerson[];
  /** The reader's own role, as last heard. */
  role(): string | null;
  status(): SyncStatus;
  close(): void;
}

function readFrame(data: unknown): { here: PresencePerson[]; role: string | null } | null {
  if (typeof data !== 'string') return null;
  let msg: unknown;
  try {
    msg = JSON.parse(data);
  } catch {
    return null;
  }
  const m = msg as { here?: unknown; role?: unknown } | null;
  if (!m || !Array.isArray(m.here)) return null;
  const here: PresencePerson[] = [];
  for (const p of m.here as Array<Partial<PresencePerson>>) {
    if (!p || typeof p.id !== 'string') continue;
    const spot = p.spot && typeof p.spot === 'object' ? p.spot : {};
    here.push({ id: p.id, name: typeof p.name === 'string' ? p.name : p.id, spot });
  }
  return { here, role: typeof m.role === 'string' ? m.role : null };
}

export function connectPresence(url: DocUrl, opts: PresenceOptions = {}): PresenceHandle {
  const listeners = new Set<(here: PresencePerson[], role: string | null) => void>();
  let here: PresencePerson[] = [];
  let role: string | null = null;
  let spot: Record<string, unknown> | null = null;
  let status: SyncStatus = 'connecting';
  let ws: WebSocket | null = null;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let retry = opts.retryMs ?? 500;

  const send = (): void => {
    if (spot && ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ spot }));
  };

  const emit = (): void => {
    for (const fn of listeners) {
      try {
        fn(here, role);
      } catch {
        // One listener failing does not stop the rest hearing.
      }
    }
  };

  const open = (): void => {
    timer = null;
    if (closed) return;
    const address = typeof url === 'function' ? url() : url;
    const socket = opts.headers
      ? new WebSocket(address, { headers: opts.headers } as unknown as string[])
      : new WebSocket(address, opts.protocols);
    ws = socket;
    socket.addEventListener('open', () => {
      retry = opts.retryMs ?? 500;
      status = 'synced';
      send();
    });
    socket.addEventListener('message', (ev) => {
      const frame = readFrame(ev.data);
      if (!frame) return;
      here = frame.here;
      role = frame.role;
      emit();
    });
    socket.addEventListener('close', (ev) => {
      if (ws === socket) ws = null;
      if (closed) return;
      // Nobody is shown while the socket is down: a stale list would say
      // people are here who may have left.
      if (here.length > 0) {
        here = [];
        emit();
      }
      const event: DocClose = { code: ev.code, reason: ev.reason };
      let keepGoing = true;
      try {
        keepGoing = opts.onClose?.(event) !== false;
      } catch {
        // A throwing callback must not leave the page silently offline.
      }
      if (isTerminalClose(event.code) || !keepGoing) {
        closed = true;
        status = 'closed';
        return;
      }
      status = 'offline';
      timer = setTimeout(open, retry);
      retry = Math.min(retry * 2, opts.maxRetryMs ?? 10_000);
    });
  };
  open();

  return {
    publish(next) {
      spot = next;
      send();
    },
    onChange(fn) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    here: () => here,
    role: () => role,
    status: () => status,
    close() {
      closed = true;
      status = 'closed';
      if (timer) clearTimeout(timer);
      timer = null;
      ws?.close();
    },
  };
}
