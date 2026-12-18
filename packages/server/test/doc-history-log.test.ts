/**
 * The history file's format (`doc-history/log.ts`): records read back as
 * written, an author is stored once per segment, a record cut short by a crash
 * costs only itself, opening a log never reads a long one, and the disk store
 * keeps its files private.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as Y from 'yjs';
import {
  DiskHistoryStore,
  type HistoryAuthor,
  HistoryLog,
  MemoryHistoryStore,
  SEGMENT_LIMITS,
} from '../src/doc-history/log.ts';
import { versionAt } from '../src/doc-history/replay.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const ALICE: HistoryAuthor = { kind: 'person', id: 'person-alice', name: 'Alice' };
const BOB: HistoryAuthor = { kind: 'person', id: 'person-bob', name: 'Bob' };

/** Three updates to one text, in order. */
function threeUpdates(): Uint8Array[] {
  const doc = new Y.Doc();
  const out: Uint8Array[] = [];
  doc.on('update', (u: Uint8Array) => out.push(u));
  const t = doc.getText('content');
  t.insert(0, 'Harborlight');
  t.insert(11, ' and Riverbend');
  t.delete(0, 12);
  return out;
}

describe('the history log', () => {
  it('reads every record back as written, with its seq, time and author', () => {
    const store = new MemoryHistoryStore();
    const log = HistoryLog.open(store, 'harborlight-notes');
    const [a, b, c] = threeUpdates();
    log.append({ at: 1000, kind: 'update', author: ALICE, update: a! });
    log.append({ at: 2000, kind: 'update', author: BOB, update: b! });
    log.append({ at: 3000, kind: 'restore', author: ALICE, update: c!, restoredTo: 0 });
    expect(log.length).toBe(3);
    const records = HistoryLog.open(store, 'harborlight-notes').records();
    expect(records.map((r) => [r.seq, r.at, r.kind, r.author.name, r.restoredTo])).toEqual([
      [0, 1000, 'update', 'Alice', undefined],
      [1, 2000, 'update', 'Bob', undefined],
      [2, 3000, 'restore', 'Alice', 0],
    ]);
    expect(versionAt(records, 1).getText('content').toString()).toBe('Harborlight and Riverbend');
    expect(versionAt(records, 2).getText('content').toString()).toBe('and Riverbend');
  });

  it('stores an author once, however many records name it', () => {
    const store = new MemoryHistoryStore();
    const log = HistoryLog.open(store, 'riverbend');
    const [a] = threeUpdates();
    log.append({ at: 1, kind: 'update', author: ALICE, update: a! });
    const one = store.size('riverbend');
    log.append({ at: 2, kind: 'update', author: ALICE, update: a! });
    const second = store.size('riverbend') - one;
    // The second record carries the update and a few bytes, not the author again.
    expect(second).toBeLessThan(a!.length + 8);
    expect(second).toBeLessThan(one);
  });

  it('keeps every whole record before a torn one, and goes on in a new segment', () => {
    const store = new MemoryHistoryStore();
    const [a, b, c] = threeUpdates();
    const first = HistoryLog.open(store, 'saltmarsh');
    first.append({ at: 1, kind: 'update', author: ALICE, update: a! });
    const whole = store.size('saltmarsh');
    first.append({ at: 2, kind: 'update', author: ALICE, update: b! });
    // A crash mid-write: the second record is half there.
    store.truncate('saltmarsh', 0, whole + 3);
    const torn = store.read('saltmarsh', 0);

    const log = HistoryLog.open(store, 'saltmarsh');
    expect(log.sinceBase).toBeNull();
    log.append({ at: 3, kind: 'update', author: BOB, update: c! });
    expect(log.records().map((r) => [r.seq, r.author.name])).toEqual([
      [0, 'Alice'],
      [1, 'Bob'],
    ]);
    // The file the crash left is not touched.
    expect(store.read('saltmarsh', 0)).toEqual(torn);
    expect(HistoryLog.open(store, 'saltmarsh').length).toBe(2);
  });

  it('takes back its own failed append, and reads on', () => {
    const store = new MemoryHistoryStore();
    const [a, b, c] = threeUpdates();
    const log = HistoryLog.open(store, 'saltmarsh');
    log.append({ at: 1, kind: 'update', author: ALICE, update: a! });
    const append = store.append.bind(store);
    const truncate = store.truncate.bind(store);
    const failPartWay = () => {
      store.append = (docId, segment, bytes) => {
        append(docId, segment, bytes.subarray(0, 5));
        store.append = append;
        throw new Error('disk full');
      };
    };
    failPartWay();
    expect(() => log.append({ at: 2, kind: 'update', author: BOB, update: b! })).toThrow();
    expect(log.endUpdates()).toEqual([a!]);
    log.append({ at: 3, kind: 'update', author: BOB, update: b! });
    expect(log.endUpdates()).toEqual([a!, b!]);

    // Nor does it matter when the cut fails too.
    failPartWay();
    store.truncate = () => {
      throw new Error('disk gone');
    };
    expect(() => log.append({ at: 4, kind: 'update', author: ALICE, update: c! })).toThrow();
    store.truncate = truncate;
    log.append({ at: 5, kind: 'update', author: ALICE, update: c! });
    expect(log.records().map((r) => r.update)).toEqual([a!, b!, c!]);
  });

  it('opens a log too long to read without reading or changing it', () => {
    const store = new MemoryHistoryStore();
    const before = HistoryLog.open(store, 'harborlight');
    // Two records, and together more than one open may read.
    const big = new Uint8Array(SEGMENT_LIMITS.read / 2 + 1);
    before.append({ at: 1, kind: 'update', author: ALICE, update: big });
    before.append({ at: 2, kind: 'update', author: BOB, update: big });
    const size = store.size('harborlight', 0);

    const reads: number[] = [];
    const read = store.read.bind(store);
    store.read = (docId, segment, from) => {
      const bytes = read(docId, segment, from);
      reads.push(bytes?.length ?? 0);
      return bytes;
    };
    const [a] = threeUpdates();
    const log = HistoryLog.open(store, 'harborlight');
    log.appendBase({ at: 3, author: { kind: 'server' }, update: a! });
    expect(log.endUpdates()).toEqual([a!]);
    expect(reads.reduce((n, r) => n + r, 0)).toBeLessThan(1000);
    expect(store.size('harborlight', 0)).toBe(size);
    expect(store.segments('harborlight')).toBe(2);
    // A reader still gets all of it, numbered through.
    expect(log.records().map((r) => [r.seq, r.kind])).toEqual([
      [0, 'update'],
      [1, 'update'],
      [2, 'base'],
    ]);
    store.remove('harborlight');
    expect(store.size('harborlight')).toBe(0);
  });

  it('reads back only the last base and what followed it, before and after a reopen', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'cw-history-log-'));
    dirs.push(dataDir);
    const store = new DiskHistoryStore(dataDir);
    const log = HistoryLog.open(store, 'riverbend');
    const [a, b, c] = threeUpdates();
    const whole = new Y.Doc();
    Y.applyUpdate(whole, a!);
    log.append({ at: 1, kind: 'update', author: ALICE, update: a! });
    expect(log.endUpdates()).toEqual([a!]);
    const start = Y.encodeStateAsUpdate(whole);
    log.append({ at: 2, kind: 'base', author: { kind: 'server' }, update: start });
    expect(log.sinceBase).toBe(0);
    // Bob is first named after the base; Alice only before it.
    log.append({ at: 3, kind: 'update', author: BOB, update: b! });
    log.append({ at: 4, kind: 'restore', author: ALICE, update: c!, restoredTo: 0 });

    const reopened = HistoryLog.open(store, 'riverbend');
    for (const l of [log, reopened]) {
      expect(l.endUpdates()).toEqual([start, b!, c!]);
      expect(l.sinceBase).toBe(2);
    }
  });

  it('keeps and removes every segment on disk, each in a private file', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'cw-history-log-'));
    dirs.push(dataDir);
    const store = new DiskHistoryStore(dataDir);
    for (const n of [0, 1, 2]) store.append('riverbend', n, new Uint8Array([n]));
    store.append('riverbend-two', 0, new Uint8Array([9]));
    expect(store.segments('riverbend')).toBe(3);
    expect(store.size('riverbend')).toBe(3);
    expect(store.read('riverbend', 2)).toEqual(new Uint8Array([2]));
    expect(statSync(store.pathOf('riverbend', 2)).mode & 0o777).toBe(0o600);
    store.remove('riverbend');
    expect(readdirSync(join(dataDir, '_history'))).toEqual(['riverbend-two.yhist']);
  });

  it('keeps a disk log in a private file under the data folder', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'cw-history-log-'));
    dirs.push(dataDir);
    const store = new DiskHistoryStore(dataDir);
    const [a] = threeUpdates();
    HistoryLog.open(store, 'harborlight').append({
      at: 1,
      kind: 'update',
      author: ALICE,
      update: a!,
    });
    const path = store.pathOf('harborlight');
    expect(path.startsWith(join(dataDir, '_history'))).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(HistoryLog.open(store, 'harborlight').records()).toHaveLength(1);
  });
});
