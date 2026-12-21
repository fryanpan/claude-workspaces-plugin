/**
 * How many sockets of each kind and how many SSE streams are open, and which
 * sockets carried sound last, for the memory lines and the forced collection. If the heap climbs because something is held, a count that
 * climbs with it names the holder. Counts only: no id, name or content.
 *
 * One tally per process, like the heap it is read beside.
 */
import { type SseStreamStats, sseStreamStats } from './sse-writer.ts';

export class SocketTally {
  private readonly open = new Map<string, number>();

  opened(kind: string): void {
    this.open.set(kind, (this.open.get(kind) ?? 0) + 1);
  }

  closed(kind: string): void {
    const left = (this.open.get(kind) ?? 0) - 1;
    if (left > 0) this.open.set(kind, left);
    else this.open.delete(kind);
  }

  /** Open sockets by kind, a kind with none left out. */
  counts(): Record<string, number> {
    return Object.fromEntries([...this.open].sort(([a], [b]) => (a < b ? -1 : 1)));
  }
}

/**
 * When each kind of socket last carried sound, in or out. An open voice socket
 * is not sound: the lead chat keeps its own open after the microphone is off.
 */
export class SoundTally {
  private readonly last = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  /** One audio frame went in or out on a socket of this kind. */
  heard(kind: string): void {
    this.last.set(kind, this.now());
  }

  /** The kinds that carried sound in the last `ms`. */
  within(ms: number): string[] {
    const since = this.now() - ms;
    return [...this.last]
      .filter(([, at]) => at > since)
      .map(([kind]) => kind)
      .sort();
  }
}

/** Fed by `socket-handlers.ts` for frames in and by each relay for frames out. */
export const recentSound = new SoundTally();

/** Fed by `socket-handlers.ts` as each socket opens and closes. */
export const openSockets = new SocketTally();

export interface ConnectionCounts {
  sockets: Record<string, number>;
  sse: SseStreamStats;
}

export function connectionCounts(): ConnectionCounts {
  return { sockets: openSockets.counts(), sse: sseStreamStats() };
}

/** `sockets=`, `sseStreams=`, `sseQueuedChars=`, `sseQueuedMax=`; no value holds a space. */
export function formatConnectionCounts(c: ConnectionCounts): string {
  const sockets = Object.entries(c.sockets).map(([kind, n]) => `${kind}:${n}`);
  return (
    `sockets=${sockets.join(',') || 'none'} sseStreams=${c.sse.streams} ` +
    `sseQueuedChars=${c.sse.queuedChars} sseQueuedMax=${c.sse.maxQueuedChars}`
  );
}
