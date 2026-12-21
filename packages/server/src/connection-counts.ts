/**
 * How many sockets of each kind and how many SSE streams are open, for the
 * memory lines. If the heap climbs because something is held, a count that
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
