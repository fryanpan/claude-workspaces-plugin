/**
 * A doc's history: every saved change, in order, with who made it and when.
 *
 * Append-only files per doc under `<dataDir>/_history/`, beside the `.ydoc`
 * and never instead of it. The `.ydoc` stays the doc's state and the only
 * thing the current code reads, so a server with history off, or a board
 * switched back off, reads every doc exactly as before.
 *
 * The log is cut into segments: `<docId>.yhist`, then `<docId>.yhist.1`, `.2`
 * and so on, read in that order. Only the newest is ever appended to or read
 * to append, and it stays small (`SEGMENT_LIMITS`), so recording a change
 * costs the same however long the history is. A segment after the first
 * starts with a base and names its own authors. An older segment is never
 * rewritten or cut.
 *
 * A record is one Yjs update (V1), so the doc as it was after record N is the
 * last base at or before N with every update after it applied (`replay.ts`).
 * Three kinds:
 *
 *   - `base`: the doc's whole state, written when a segment starts and
 *     whenever the doc changed with nothing recorded (a board switched off
 *     for a while, a board doc compacted at load). Reading starts again
 *     from it.
 *   - `update`: one change, as the doc emitted it.
 *   - `restore`: one change that put back an earlier version (`restoredTo`).
 *
 * On disk each record is a length-prefixed lib0 frame, so a record cut short
 * by a crash is found, and the records before it still read; the next one
 * starts a new segment. Authors are written once per segment and referred to
 * by number, so a keystroke costs its update plus about four bytes.
 */
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  truncateSync,
} from 'node:fs';
import { join } from 'node:path';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';

/** Who made a change, as the server knew it. Never from a page's claim. */
export interface HistoryAuthor {
  /** `server` is the server's own housekeeping, and the author of a base. */
  kind: 'person' | 'agent' | 'server';
  /** The signed-in account or agent id. Absent when nobody was proved. */
  id?: string;
  /** The name that account or agent carries on this server. */
  name?: string;
  /** For `server`: the transaction origin it wrote under, when it had one. */
  via?: string;
}

export type HistoryKind = 'base' | 'update' | 'restore';

export interface HistoryRecord {
  /** 0-based position among this doc's records. */
  seq: number;
  /** Epoch ms when the server recorded it. */
  at: number;
  kind: HistoryKind;
  author: HistoryAuthor;
  /** A Yjs V1 update: the whole state for a base, one change otherwise. */
  update: Uint8Array;
  /** For a restore: the seq of the version it put back. */
  restoredTo?: number;
}

/** Where the history files are kept: numbered segments per doc, from 0.
 *  Synchronous, like the doc state store. */
export interface HistoryStore {
  /** One segment from byte `from` (default the start), or null when there
   *  is no such segment. */
  read(docId: string, segment: number, from?: number): Uint8Array | null;
  append(docId: string, segment: number, bytes: Uint8Array): void;
  /** Cut a segment back to `length` bytes: only to undo this process's own
   *  append that failed part way. */
  truncate(docId: string, segment: number, length: number): void;
  /** How many segments the doc has. */
  segments(docId: string): number;
  /** Bytes in one segment, or with no segment named in all of them. */
  size(docId: string, segment?: number): number;
  /** Remove the doc's whole history: the doc itself was destroyed. */
  remove(docId: string): void;
}

export function historyDir(dataDir: string): string {
  return join(dataDir, '_history');
}

/** `size` over every segment. */
function totalSize(store: HistoryStore, docId: string): number {
  let sum = 0;
  for (let i = store.segments(docId) - 1; i >= 0; i--) sum += store.size(docId, i);
  return sum;
}

export class DiskHistoryStore implements HistoryStore {
  private readonly dir: string;
  constructor(dataDir: string) {
    this.dir = historyDir(dataDir);
  }

  pathOf(docId: string, segment = 0): string {
    return join(this.dir, `${docId}.yhist${segment === 0 ? '' : `.${segment}`}`);
  }

  read(docId: string, segment: number, from = 0): Uint8Array | null {
    const path = this.pathOf(docId, segment);
    if (!existsSync(path)) return null;
    if (from === 0) return new Uint8Array(readFileSync(path));
    const out = new Uint8Array(Math.max(0, statSync(path).size - from));
    const fd = openSync(path, 'r');
    try {
      let got = 0;
      while (got < out.length) {
        const n = readSync(fd, out, got, out.length - got, from + got);
        if (n === 0) break;
        got += n;
      }
      return out.subarray(0, got);
    } finally {
      closeSync(fd);
    }
  }

  append(docId: string, segment: number, bytes: Uint8Array): void {
    if (!existsSync(this.dir)) mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    appendFileSync(this.pathOf(docId, segment), bytes, { mode: 0o600 });
  }

  truncate(docId: string, segment: number, length: number): void {
    const path = this.pathOf(docId, segment);
    if (existsSync(path)) truncateSync(path, length);
  }

  segments(docId: string): number {
    let n = 0;
    while (existsSync(this.pathOf(docId, n))) n++;
    return n;
  }

  size(docId: string, segment?: number): number {
    if (segment === undefined) return totalSize(this, docId);
    const path = this.pathOf(docId, segment);
    return existsSync(path) ? statSync(path).size : 0;
  }

  /** Newest first, so a crash part way leaves no gap that hides the rest. */
  remove(docId: string): void {
    for (let i = this.segments(docId) - 1; i >= 0; i--) {
      rmSync(this.pathOf(docId, i), { force: true });
    }
  }
}

/** History in a map: for tests. A restart is a new recorder handed the same instance. */
export class MemoryHistoryStore implements HistoryStore {
  private readonly files = new Map<string, Uint8Array[]>();

  read(docId: string, segment: number, from = 0): Uint8Array | null {
    return this.files.get(docId)?.[segment]?.slice(from) ?? null;
  }

  append(docId: string, segment: number, bytes: Uint8Array): void {
    const segments = this.files.get(docId) ?? [];
    const prev = segments[segment] ?? new Uint8Array(0);
    const next = new Uint8Array(prev.length + bytes.length);
    next.set(prev);
    next.set(bytes, prev.length);
    segments[segment] = next;
    this.files.set(docId, segments);
  }

  truncate(docId: string, segment: number, length: number): void {
    const segments = this.files.get(docId);
    const f = segments?.[segment];
    if (segments && f) segments[segment] = f.slice(0, length);
  }

  segments(docId: string): number {
    return this.files.get(docId)?.length ?? 0;
  }

  size(docId: string, segment?: number): number {
    if (segment === undefined) return totalSize(this, docId);
    return this.files.get(docId)?.[segment]?.length ?? 0;
  }

  remove(docId: string): void {
    this.files.delete(docId);
  }
}

/**
 * When a log moves on to a new segment. A segment takes `grow` bytes, or four
 * times its base when that is more, so the bases add at most about a third
 * to the log. `read` is the largest segment read in order to append; one
 * larger (a log from before segments) is left as it is and a new one begun.
 */
export const SEGMENT_LIMITS = { grow: 8 * 1024 * 1024, read: 16 * 1024 * 1024 };

const TAG_AUTHOR = 0;
const TAG_OF: Record<HistoryKind, number> = { base: 1, update: 2, restore: 3 };
const KIND_OF: Record<number, HistoryKind> = { 1: 'base', 2: 'update', 3: 'restore' };

/** What a parse leaves behind for the next append. */
interface Tail {
  authors: Map<string, number>;
  lastAt: number;
  nextSeq: number;
  /** Bytes up to the end of the last whole record. */
  goodLength: number;
  /** The last base: its seq, and the bytes its frame runs between. Before
   *  the start of the log when it has none. */
  base: { seq: number; start: number; end: number };
}

export interface ParsedLog extends Tail {
  records: HistoryRecord[];
}

/** Read one segment. A torn or garbled last frame ends the read there. */
export function parseLog(bytes: Uint8Array | null): ParsedLog {
  const out: ParsedLog = {
    records: [],
    authors: new Map(),
    lastAt: 0,
    nextSeq: 0,
    goodLength: 0,
    base: { seq: -1, start: 0, end: 0 },
  };
  if (!bytes) return out;
  const byIndex: HistoryAuthor[] = [];
  const dec = decoding.createDecoder(bytes);
  while (decoding.hasContent(dec)) {
    try {
      const frame = decoding.readVarUint8Array(dec);
      const f = decoding.createDecoder(frame);
      const tag = decoding.readVarUint(f);
      if (tag === TAG_AUTHOR) {
        const json = decoding.readVarString(f);
        out.authors.set(json, byIndex.length);
        byIndex.push(JSON.parse(json) as HistoryAuthor);
      } else {
        const kind = KIND_OF[tag];
        if (!kind) throw new Error(`unknown record tag ${tag}`);
        const at = out.lastAt + decoding.readVarUint(f);
        const author = byIndex[decoding.readVarUint(f)];
        if (!author) throw new Error('record names an author never written');
        const restoredTo = kind === 'restore' ? decoding.readVarUint(f) : undefined;
        const update = decoding.readVarUint8Array(f);
        out.records.push({
          seq: out.nextSeq++,
          at,
          kind,
          author,
          update,
          ...(restoredTo !== undefined ? { restoredTo } : {}),
        });
        out.lastAt = at;
        if (kind === 'base') {
          out.base = { seq: out.nextSeq - 1, start: out.goodLength, end: dec.pos };
        }
      }
      out.goodLength = dec.pos;
    } catch {
      break;
    }
  }
  return out;
}

/** The updates in a run of whole frames, without their authors or times. */
function updatesIn(bytes: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  const dec = decoding.createDecoder(bytes);
  while (decoding.hasContent(dec)) {
    const f = decoding.createDecoder(decoding.readVarUint8Array(dec));
    const tag = decoding.readVarUint(f);
    if (tag === TAG_AUTHOR) continue;
    decoding.readVarUint(f); // when
    decoding.readVarUint(f); // who
    if (tag === TAG_OF.restore) decoding.readVarUint(f);
    out.push(decoding.readVarUint8Array(f));
  }
  return out;
}

const emptyTail = (): Tail => ({
  authors: new Map(),
  lastAt: 0,
  nextSeq: 0,
  goodLength: 0,
  base: { seq: -1, start: 0, end: 0 },
});

/** One doc's log, open for appending to its newest segment. */
export class HistoryLog {
  /** Records in the segments before this one; counted only when asked. */
  private earlier: number | null = null;

  private constructor(
    private readonly store: HistoryStore,
    readonly docId: string,
    private segment: number,
    private tail: Tail,
  ) {}

  /**
   * Open a doc's log, reading at most its newest segment. One too large to
   * read here, or ending in a record a crash cut short, is left as it is and
   * the log goes on in a new segment.
   */
  static open(store: HistoryStore, docId: string): HistoryLog {
    const last = store.segments(docId) - 1;
    if (last < 0) return new HistoryLog(store, docId, 0, emptyTail());
    const size = store.size(docId, last);
    if (size > SEGMENT_LIMITS.read) return new HistoryLog(store, docId, last + 1, emptyTail());
    const { records: _r, ...tail } = parseLog(store.read(docId, last));
    if (tail.goodLength < size) {
      console.error(
        `[doc-history] ${docId}: a torn record (${size - tail.goodLength} bytes) ends segment ${last}`,
      );
      return new HistoryLog(store, docId, last + 1, emptyTail());
    }
    return new HistoryLog(store, docId, last, tail);
  }

  /** How many records the log holds. Reads every earlier segment once, so
   *  only a reader of history asks; recording never does. */
  get length(): number {
    if (this.earlier === null) {
      this.earlier = 0;
      for (let i = 0; i < this.segment; i++) {
        this.earlier += parseLog(this.store.read(this.docId, i)).nextSeq;
      }
    }
    return this.earlier + this.tail.nextSeq;
  }

  /** Append one record in one write. */
  append(rec: Omit<HistoryRecord, 'seq'>): void {
    const enc = encoding.createEncoder();
    const json = JSON.stringify(rec.author);
    let index = this.tail.authors.get(json);
    const newAuthor = index === undefined;
    if (index === undefined) {
      index = this.tail.authors.size;
      const a = encoding.createEncoder();
      encoding.writeVarUint(a, TAG_AUTHOR);
      encoding.writeVarString(a, json);
      encoding.writeVarUint8Array(enc, encoding.toUint8Array(a));
    }
    // A clock that stepped back records no time passing, never a negative.
    const at = Math.max(rec.at, this.tail.lastAt);
    const r = encoding.createEncoder();
    encoding.writeVarUint(r, TAG_OF[rec.kind]);
    encoding.writeVarUint(r, at - this.tail.lastAt);
    encoding.writeVarUint(r, index);
    if (rec.kind === 'restore') encoding.writeVarUint(r, rec.restoredTo ?? 0);
    encoding.writeVarUint8Array(r, rec.update);
    encoding.writeVarUint8Array(enc, encoding.toUint8Array(r));
    const bytes = encoding.toUint8Array(enc);
    const start = this.tail.goodLength;
    try {
      this.store.append(this.docId, this.segment, bytes);
    } catch (err) {
      // Part of it may be there. Take back only what this call wrote, so the
      // next append does not land after half a record; failing that, leave
      // it and go on in a new segment.
      try {
        this.store.truncate(this.docId, this.segment, start);
      } catch {
        this.nextSegment();
      }
      throw err;
    }
    // Only after the write: a failed append leaves the tail as the file is.
    if (newAuthor) this.tail.authors.set(json, index);
    this.tail.lastAt = at;
    this.tail.goodLength += bytes.length;
    const seq = this.tail.nextSeq++;
    if (rec.kind === 'base') this.tail.base = { seq, start, end: this.tail.goodLength };
  }

  /** Append a base, in a new segment when this one is full. */
  appendBase(rec: Omit<HistoryRecord, 'seq' | 'kind' | 'restoredTo'>): void {
    if (this.full) this.nextSegment();
    this.append({ ...rec, kind: 'base' });
  }

  private nextSegment(): void {
    if (this.earlier !== null) this.earlier += this.tail.nextSeq;
    this.segment++;
    this.tail = emptyTail();
  }

  /** Has this segment taken all it should? The next base starts another. */
  get full(): boolean {
    const { goodLength, base } = this.tail;
    return goodLength > Math.max(SEGMENT_LIMITS.grow, 4 * (base.end - base.start));
  }

  /** How many records replaying this segment's end would take, after its
   *  last base; null when the segment is empty. */
  get sinceBase(): number | null {
    const { nextSeq, base } = this.tail;
    return nextSeq === 0 ? null : nextSeq - 1 - base.seq;
  }

  /** The newest segment's last base and every update after it, read without
   *  the rest. Applied in order they give the doc the log ends at. */
  endUpdates(): Uint8Array[] {
    const { base, goodLength } = this.tail;
    const bytes = this.store.read(this.docId, this.segment, base.start);
    return bytes ? updatesIn(bytes.subarray(0, goodLength - base.start)) : [];
  }

  /** Every record of every segment, read fresh from the store. */
  records(): HistoryRecord[] {
    const out: HistoryRecord[] = [];
    let at = 0;
    for (let i = 0; i <= this.segment; i++) {
      for (const r of parseLog(this.store.read(this.docId, i)).records) {
        // A clock that stepped back between segments reads as no time passing.
        at = Math.max(at, r.at);
        out.push({ ...r, seq: out.length, at });
      }
    }
    return out;
  }
}
