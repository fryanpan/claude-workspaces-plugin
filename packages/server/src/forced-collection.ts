/**
 * One forced full garbage collection when the JS heap has climbed, and the
 * line that says what it freed.
 *
 * Prod's heap has climbed from 300 MB to over 1 GB in a few hours and then
 * dropped back in one step. JavaScriptCore's own rule allows that: Bun asks
 * for a collection about once a second, but those are "eden" collections,
 * which never free an object that already survived one. A full collection
 * waits until the heap is about four times what the last full one left
 * (ops.md has the arithmetic). Anything a request holds across an `await` can
 * survive an eden collection, so a quiet server can fill with garbage that
 * only a full collection frees. That this is what prod's climbs are is not
 * proven; the line below is the evidence.
 *
 * `result=held` means the collection freed less than a quarter, so the memory
 * is in use and the climb has another cause. After `freed`, compare the second
 * heap figure with the usual 300 MB: what is left above it was not garbage. The next try then waits six
 * hours, because each one stops the server while it runs.
 *
 * The pause is audible, so it never runs while a meeting is recording or a
 * socket carrying sound is open; the next check tries again. An open socket
 * counts even when nobody is speaking, so a page left open can hold it off for
 * hours; the `deferred` line repeats each hour to show that. The voice
 * conversation API streams text over HTTP and is not waited for.
 */
import {
  type ConnectionCounts,
  connectionCounts,
  formatConnectionCounts,
} from './connection-counts.ts';
import { backgroundPasses } from './event-loop.ts';
import { readHeap } from './process-sample.ts';

const MB = 1024 * 1024;
export const FORCED_COLLECTION_CHECK_MS = 30_000;
/** Heap size above which a collection is forced. */
export const FORCED_COLLECTION_HEAP_BYTES = 700 * MB;
/** Least time between two forced collections. */
export const FORCED_COLLECTION_GAP_MS = 30 * 60_000;
/** The same, after one that found the memory in use. */
export const FORCED_COLLECTION_HELD_GAP_MS = 6 * 60 * 60_000;
/** How often a collection still waiting for quiet says so again. */
export const FORCED_COLLECTION_DEFERRED_LOG_MS = 60 * 60_000;
/** Freeing less than this share of the heap means it is held. */
const FREED_SHARE = 0.25;

/** Socket kinds that carry sound, one way or the other. */
const SOUND_KINDS = ['audio', 'voice', 'spoken', 'app-voice', 'recall'];

export interface ForcedCollectionOptions {
  /** Meetings recording now. */
  recording: () => number;
  /** A synchronous full collection; `Bun.gc(true)` by default, null outside Bun. */
  gc?: (() => void) | null;
  readHeapBytes?: () => number;
  readBuffers?: () => { arrayBuffers: number; external: number };
  connections?: () => ConnectionCounts;
  now?: () => number;
  /** The clock the pause is measured on. */
  perfNow?: () => number;
  write?: (line: string) => void;
}

function defaultGc(): (() => void) | null {
  return typeof Bun === 'undefined' ? null : () => Bun.gc(true);
}

/** `check()` is the whole decision; `start()` only puts it on a timer. */
export class ForcedCollection {
  private readonly gc: (() => void) | null;
  private readonly readHeapBytes: () => number;
  private readonly readBuffers: () => { arrayBuffers: number; external: number };
  private readonly connections: () => ConnectionCounts;
  private readonly now: () => number;
  private readonly perfNow: () => number;
  private readonly write: (line: string) => void;
  private dueMs = Number.NEGATIVE_INFINITY;
  /** The current wait for quiet: when it began and when it was last logged. */
  private deferred: { sinceMs: number; loggedMs: number } | null = null;
  private ticker: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly opts: ForcedCollectionOptions) {
    this.gc = opts.gc === undefined ? defaultGc() : opts.gc;
    this.readHeapBytes = opts.readHeapBytes ?? readHeap;
    this.readBuffers = opts.readBuffers ?? (() => process.memoryUsage());
    this.connections = opts.connections ?? connectionCounts;
    this.now = opts.now ?? Date.now;
    this.perfNow = opts.perfNow ?? (() => performance.now());
    this.write = opts.write ?? ((line) => console.error(line));
  }

  start(): void {
    if (this.ticker || !this.gc) return;
    this.ticker = setInterval(
      () => backgroundPasses.run('forced-collection', () => this.check()),
      FORCED_COLLECTION_CHECK_MS,
    );
    this.ticker.unref?.();
  }

  stop(): void {
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
  }

  /** Collect if it is due; returns the line it printed, or null. Never throws. */
  check(): string | null {
    const { gc } = this;
    const nowMs = this.now();
    if (!gc || nowMs < this.dueMs) return null;
    try {
      const heapBefore = this.readHeapBytes();
      if (heapBefore <= FORCED_COLLECTION_HEAP_BYTES) {
        this.deferred = null;
        return null;
      }
      const connections = this.connections();
      const sound = this.soundNow(connections);
      if (sound) {
        const last = this.deferred;
        if (last && nowMs - last.loggedMs < FORCED_COLLECTION_DEFERRED_LOG_MS) return null;
        const sinceMs = last?.sinceMs ?? nowMs;
        this.deferred = { sinceMs, loggedMs: nowMs };
        return this.print(
          `[mem] forced collection deferred heap=${Math.round(heapBefore / MB)} MB for=${sound} ` +
            `waited=${Math.round((nowMs - sinceMs) / 60_000)}min`,
        );
      }
      this.deferred = null;
      const before = this.readBuffers();
      // Set first, so a collection that throws is not retried every check.
      this.dueMs = nowMs + FORCED_COLLECTION_GAP_MS;
      const t0 = this.perfNow();
      gc();
      const tookMs = this.perfNow() - t0;
      const heapAfter = this.readHeapBytes();
      const after = this.readBuffers();
      const held = heapBefore - heapAfter < heapBefore * FREED_SHARE;
      if (held) this.dueMs = nowMs + FORCED_COLLECTION_HELD_GAP_MS;
      const span = (a: number, b: number) => `${Math.round(a / MB)}->${Math.round(b / MB)} MB`;
      return this.print(
        `[mem] forced collection heap=${span(heapBefore, heapAfter)} ` +
          `arrayBuffers=${span(before.arrayBuffers, after.arrayBuffers)} ` +
          `external=${span(before.external, after.external)} took=${Math.round(tookMs)} ms ` +
          `result=${held ? 'held' : 'freed'} ${formatConnectionCounts(connections)}`,
      );
    } catch {
      return null;
    }
  }

  /** What a pause would be heard in, as `meeting:1,audio:2`, or null. */
  private soundNow(c: ConnectionCounts): string | null {
    const on = SOUND_KINDS.map((kind) => ({ kind, n: c.sockets[kind] ?? 0 }));
    const live = [{ kind: 'meeting', n: this.opts.recording() }, ...on].filter((s) => s.n > 0);
    return live.map((s) => `${s.kind}:${s.n}`).join(',') || null;
  }

  private print(line: string): string {
    this.write(line);
    return line;
  }
}
