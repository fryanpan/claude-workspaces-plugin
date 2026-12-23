/**
 * The cold-threads cache on its own: it decodes once per unchanged doc,
 * stays inside both of its bounds, and every state verb that changes what a
 * read returns forgets the doc; what it saves, a later cache reads back only
 * for docs whose state is unchanged. The server-level behaviour is
 * `home-cold-threads-cache.test.ts`.
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Thread, createThread, listThreadsWithLinks } from '@claude-workspaces/core';
import * as Y from 'yjs';
import {
  ColdThreadsCache,
  anchorBufferBytes,
  forgettingWrites,
} from '../src/cold-threads-cache.ts';
import { MemoryDocStateStore } from '../src/doc-state/memory.ts';

const thread = (id: string, text = 'Alice, which tide?'): Thread =>
  ({ id, status: 'open', comments: [{ id: `${id}-c`, text }] }) as unknown as Thread;

/** A reader that counts how often it is asked. */
function reader(threads: Thread[]) {
  let calls = 0;
  return {
    read: () => {
      calls++;
      return threads;
    },
    calls: () => calls,
  };
}

describe('ColdThreadsCache', () => {
  it('reads a doc once, then answers from memory with a fresh array each time', () => {
    const cache = new ColdThreadsCache();
    const r = reader([thread('t1'), thread('t2')]);
    const a = cache.get('task:harborlight', r.read);
    a.reverse();
    const b = cache.get('task:harborlight', r.read);
    expect(r.calls()).toBe(1);
    expect(b.map((t) => t.id)).toEqual(['t1', 't2']);
    expect(cache.stats()).toMatchObject({ docs: 1, hits: 1, misses: 1 });
  });

  // A Map that drops and re-adds entries rebuilds its table, and each old
  // table points at the next. On macOS a stale pointer in the engine keeps one
  // old table, and through it every later one and all it ever held. A paused
  // iterator keeps one the same way on every system.
  it('lets go of evicted comments while an early table of its map is still held', async () => {
    const LIVE = 100;
    const cache = new ColdThreadsCache(LIVE);
    const decoded: WeakRef<object>[] = [];
    const visit = (from: number, to: number): void => {
      for (let i = from; i < to; i++) {
        cache.get(`task:saltmarsh-${i}`, () => {
          const threads = [thread(`t${i}`)];
          decoded.push(new WeakRef(threads[0]?.comments as object));
          return threads;
        });
      }
    };
    visit(0, LIVE);
    const entries = Reflect.get(cache, 'entries') as { values(): Iterator<unknown> };
    const paused = entries.values();
    paused.next();
    for (let from = LIVE; from < 4000; from += 100) {
      visit(from, from + 100);
      await new Promise((r) => setImmediate(r));
    }
    Bun.gc(true);
    await new Promise((r) => setImmediate(r));
    Bun.gc(true);
    expect(cache.stats().docs).toBe(LIVE);
    expect(decoded.filter((r) => r.deref() !== undefined).length).toBeLessThan(1000);
    expect(paused.next().done).toBe(false);
  });

  it('forget makes the next read decode again', () => {
    const cache = new ColdThreadsCache();
    const r = reader([thread('t1')]);
    cache.get('task:riverbend', r.read);
    cache.forget('task:riverbend');
    cache.get('task:riverbend', r.read);
    expect(r.calls()).toBe(2);
    expect(cache.stats().docs).toBe(1);
  });

  it('holds at most maxDocs, dropping the least recently read', () => {
    const cache = new ColdThreadsCache(2, Number.MAX_SAFE_INTEGER);
    const r = reader([thread('t1')]);
    cache.get('a', r.read);
    cache.get('b', r.read);
    cache.get('a', r.read); // a is now the most recent
    cache.get('c', r.read); // b goes
    expect(cache.stats().docs).toBe(2);
    const before = r.calls();
    cache.get('a', r.read);
    cache.get('c', r.read);
    expect(r.calls()).toBe(before);
    cache.get('b', r.read);
    expect(r.calls()).toBe(before + 1);
  });

  it('holds no more than maxChars of estimated text, and never keeps a doc bigger than that', () => {
    const big = [thread('t1', 'x'.repeat(5_000))];
    const cache = new ColdThreadsCache(100, 12_000);
    const r = reader(big);
    cache.get('a', r.read);
    cache.get('b', r.read);
    cache.get('c', r.read);
    expect(cache.stats().chars).toBeLessThanOrEqual(12_000);
    expect(cache.stats().docs).toBe(2);

    const tiny = new ColdThreadsCache(100, 1_000);
    const huge = reader(big);
    expect(tiny.get('a', huge.read)).toHaveLength(1);
    tiny.get('a', huge.read);
    expect(huge.calls()).toBe(2);
    expect(tiny.stats()).toMatchObject({ docs: 0, chars: 0 });
  });
});

describe('the docs a ColdThreadsCache is told to keep', () => {
  const ROOM = Number.MAX_SAFE_INTEGER;
  /** Reads `ids` in order; answers which of them were decoded. */
  const readAll = (cache: ColdThreadsCache, ids: string[]): string[] =>
    ids.filter((id) => {
      const r = reader([thread('t1')]);
      cache.get(id, r.read);
      return r.calls() > 0;
    });

  it('stay while other docs come and go, whether held before the call or after it', () => {
    const cache = new ColdThreadsCache(3, ROOM);
    cache.get('a', reader([thread('t1')]).read);
    cache.keep(new Set(['a', 'b']));
    cache.get('b', reader([thread('t1')]).read);
    expect(readAll(cache, ['x', 'y', 'z'])).toEqual(['x', 'y', 'z']);
    expect(readAll(cache, ['a', 'b', 'z'])).toEqual([]);
    // Control: among the others the least recently read still goes first.
    expect(readAll(cache, ['x'])).toEqual(['x']);
    expect(cache.stats().docs).toBe(3);
  });

  it('are held up to the bound and no further: only the ones over it are decoded again', () => {
    const cache = new ColdThreadsCache(3, ROOM);
    const ids = ['a', 'b', 'c', 'd'];
    cache.keep(new Set(ids));
    expect(readAll(cache, ids)).toEqual(ids);
    expect(cache.stats().docs).toBe(3);
    expect(readAll(cache, ids)).toEqual(['d']);
    expect(readAll(cache, ids)).toEqual(['d']);
    expect(cache.stats().docs).toBe(3);
  });

  it('do not push the others out when they would not fit anyway', () => {
    const cache = new ColdThreadsCache(100, 12_000);
    const sized = (chars: number) => reader([thread('t1', 'x'.repeat(chars))]);
    cache.keep(new Set(['a', 'b']));
    cache.get('a', sized(8_000).read);
    cache.get('x', sized(2_000).read);
    // Bigger than the room the kept docs leave: turned away, and 'x' stays.
    cache.get('b', sized(5_000).read);
    expect(readAll(cache, ['a', 'x'])).toEqual([]);
    // Control: a kept doc that does fit takes the room 'x' had.
    cache.get('b', sized(3_000).read);
    expect(readAll(cache, ['a', 'b'])).toEqual([]);
    expect(readAll(cache, ['x'])).toEqual(['x']);
  });

  it('nor does any other doc that would not fit beside them', () => {
    const cache = new ColdThreadsCache(100, 12_000);
    const sized = (chars: number) => reader([thread('t1', 'x'.repeat(chars))]);
    cache.keep(new Set(['a']));
    cache.get('a', sized(8_000).read);
    cache.get('x', sized(2_000).read);
    cache.get('y', sized(5_000).read);
    expect(readAll(cache, ['a', 'x'])).toEqual([]);
  });

  it('give their room back once no longer named, and once forgotten', () => {
    const sized = (chars: number) => reader([thread('t1', 'x'.repeat(chars))]);
    for (const release of [
      (cache: ColdThreadsCache) => cache.keep(new Set(['b'])),
      (cache: ColdThreadsCache) => cache.forget('a'),
    ]) {
      const cache = new ColdThreadsCache(100, 12_000);
      cache.keep(new Set(['a', 'b']));
      cache.get('a', sized(8_000).read);
      release(cache);
      cache.get('b', sized(5_000).read);
      expect(readAll(cache, ['b'])).toEqual([]);
    }
  });

  it('go like any other once a later call leaves them out', () => {
    const cache = new ColdThreadsCache(2, ROOM);
    cache.keep(new Set(['a', 'b']));
    readAll(cache, ['a', 'b']);
    cache.keep(new Set(['b', 'c']));
    expect(readAll(cache, ['c'])).toEqual(['c']);
    expect(readAll(cache, ['b', 'c'])).toEqual([]);
    expect(readAll(cache, ['a'])).toEqual(['a']);
  });

  it('are decoded again after forget, and leave no weight behind', () => {
    const cache = new ColdThreadsCache();
    cache.keep(new Set(['a']));
    readAll(cache, ['a']);
    cache.forget('a');
    expect(cache.stats()).toMatchObject({ docs: 0, chars: 0 });
    expect(readAll(cache, ['a'])).toEqual(['a']);
  });
});

describe('ColdThreadsCache across processes', () => {
  const withDir = (run: (path: string) => void) => {
    const dir = mkdtempSync(join(tmpdir(), 'cold-threads-save-'));
    try {
      run(join(dir, 'cold-threads.json'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('a restored entry answers while its stamp holds, and is decoded again once it moved', () => {
    withDir((path) => {
      const first = new ColdThreadsCache();
      first.get('task:harborlight', reader([thread('t1')]).read, () => 100);
      first.get('task:riverbend', reader([thread('t2')]).read, () => 200);
      expect(first.save(path)).toBe(2);

      const next = new ColdThreadsCache();
      expect(next.load(path)).toBe(2);
      const same = reader([thread('never')]);
      expect(next.get('task:harborlight', same.read, () => 100).map((t) => t.id)).toEqual(['t1']);
      expect(same.calls()).toBe(0);
      // Control: the riverbend doc was written after the save.
      const moved = reader([thread('t2-new')]);
      expect(next.get('task:riverbend', moved.read, () => 201).map((t) => t.id)).toEqual([
        't2-new',
      ]);
      expect(moved.calls()).toBe(1);
      // A reader that cannot say the stamp gets no restored answer either.
      const unstamped = new ColdThreadsCache();
      unstamped.load(path);
      const r = reader([thread('t1-read')]);
      expect(unstamped.get('task:harborlight', r.read).map((t) => t.id)).toEqual(['t1-read']);
      expect(r.calls()).toBe(1);
    });
  });

  it('saves the kept docs last, so a smaller cache drops the others on the way in', () => {
    withDir((path) => {
      const cache = new ColdThreadsCache();
      cache.keep(new Set(['task:harborlight']));
      for (const id of ['task:harborlight', 'task:riverbend', 'task:saltmarsh']) {
        cache.get(id, reader([thread('t1')]).read, () => 100);
      }
      expect(cache.save(path)).toBe(3);
      const next = new ColdThreadsCache(1, Number.MAX_SAFE_INTEGER);
      next.load(path);
      const r = reader([thread('never')]);
      next.get('task:harborlight', r.read, () => 100);
      expect(r.calls()).toBe(0);
    });
  });

  it('a kept entry read back is decoded again when its doc was written since', () => {
    withDir((path) => {
      const first = new ColdThreadsCache();
      first.get('task:harborlight', reader([thread('t1')]).read, () => 100);
      expect(first.save(path)).toBe(1);

      const next = new ColdThreadsCache();
      next.keep(new Set(['task:harborlight']));
      next.load(path);
      const moved = reader([thread('t1-new')]);
      for (let i = 0; i < 2; i++) {
        const threads = next.get('task:harborlight', moved.read, () => 101);
        expect(threads.map((t) => t.id)).toEqual(['t1-new']);
      }
      expect(moved.calls()).toBe(1);
    });
  });

  it('saves no entry it holds without a stamp', () => {
    withDir((path) => {
      const cache = new ColdThreadsCache();
      cache.get('task:saltmarsh', reader([thread('t1')]).read);
      cache.get('task:harborlight', reader([thread('t2')]).read, () => undefined);
      expect(cache.save(path)).toBe(0);
      expect(new ColdThreadsCache().load(path)).toBe(0);
    });
  });

  it('a missing, damaged or foreign file loads nothing', () => {
    withDir((path) => {
      expect(new ColdThreadsCache().load(path)).toBe(0);
      writeFileSync(path, '{"v":1,"entries":[["task:a",1,[{"id":"t"}]]');
      expect(new ColdThreadsCache().load(path)).toBe(0);
      writeFileSync(path, JSON.stringify({ v: 2, entries: [['task:a', 1, [thread('t')]]] }));
      expect(new ColdThreadsCache().load(path)).toBe(0);
      // A thread with no comment list would break every reader: skipped.
      writeFileSync(
        path,
        JSON.stringify({
          v: 1,
          entries: [
            ['task:a', 1, [{ id: 't' }]],
            ['task:b', 1, [thread('t')]],
          ],
        }),
      );
      const cache = new ColdThreadsCache();
      expect(cache.load(path)).toBe(1);
      expect(cache.stats().docs).toBe(1);
    });
  });
});

describe('anchorBufferBytes', () => {
  /** A thread anchored by two views into `state`, as a decode leaves it. */
  const anchored = (state: Uint8Array, orphan = false): Thread => {
    const anchor = {
      kind: 'text-range',
      startRel: state.subarray(0, 4),
      endRel: state.subarray(4, 8),
    };
    return {
      ...thread('t'),
      anchor: orphan ? { kind: 'orphan', original: anchor } : anchor,
    } as unknown as Thread;
  };

  it('counts the whole buffer behind a view, once however many views share it', () => {
    const state = new Uint8Array(1000);
    expect(anchorBufferBytes([anchored(state)])).toBe(1000);
    expect(anchorBufferBytes([anchored(state), anchored(state, true)])).toBe(1000);
    expect(anchorBufferBytes([anchored(state), anchored(new Uint8Array(50), true)])).toBe(1050);
  });

  it('is zero for threads whose anchors hold no bytes', () => {
    expect(anchorBufferBytes([])).toBe(0);
    const onElement = { ...thread('t'), anchor: { kind: 'element', selector: 'p' } };
    expect(anchorBufferBytes([onElement as unknown as Thread])).toBe(0);
  });
});

describe('a cached doc and the bytes it was decoded from', () => {
  /** The threads of a saved doc of about 50KB, decoded as a cold read does. */
  const decoded = (): Thread[] => {
    const doc = new Y.Doc();
    const text = doc.getText('content');
    text.insert(0, 'The tide turns at noon. '.repeat(2_000));
    const rel = (i: number) =>
      Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(text, i));
    const range = {
      kind: 'text-range' as const,
      startRel: rel(4),
      endRel: rel(8),
      snippet: { text: 'tide' },
    };
    const anchors = [range, { kind: 'orphan' as const, original: range, lastSeenAt: 1 }];
    for (const [i, anchor] of anchors.entries()) {
      createThread(doc, {
        threadId: `t${i}`,
        anchor,
        createdBy: { id: 'alice', name: 'Alice', kind: 'known', color: '#2a6f97' },
        firstComment: { id: `c${i}`, text: 'Which tide?' },
      });
    }
    const copy = new Y.Doc();
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
    return listThreadsWithLinks(copy);
  };

  it('keeps the anchor positions and lets the rest of the doc go', () => {
    const fresh = decoded();
    // The control: straight from the decode, an anchor holds the whole doc.
    expect(anchorBufferBytes(fresh)).toBeGreaterThan(40_000);

    const cache = new ColdThreadsCache();
    const first = cache.get('chart', () => fresh);
    const again = cache.get('chart', () => []);
    for (const kept of [first, again]) {
      expect(kept).toEqual(fresh);
      expect(anchorBufferBytes(kept)).toBeLessThan(1_000);
    }
  });
});

describe('forgettingWrites', () => {
  it('forgets the doc on every verb that changes what read returns, and on no read', () => {
    const forgotten: string[] = [];
    const store = forgettingWrites(new MemoryDocStateStore(), (id) => forgotten.push(id));
    const bytes = new Uint8Array([1, 2, 3]);

    store.write('a', bytes);
    expect(store.read('a')).toEqual(bytes);
    expect(store.has('a')).toBe(true);
    store.savedAt('a');
    store.list();
    expect(forgotten).toEqual(['a']);

    store.move('a', 'live', 'archive');
    store.move('a', 'archive', 'live');
    store.stageDelete('a');
    store.unstageDelete('a');
    store.stageDelete('a');
    store.dropStaged('a');
    store.write('b', bytes);
    store.remove('b');
    expect(forgotten).toEqual(['a', 'a', 'a', 'a', 'a', 'a', 'a', 'b', 'b']);
    expect(store.kind).toBe(new MemoryDocStateStore().kind);
  });
});
