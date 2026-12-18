/**
 * The doc copy's databases when one never answers its open, or answers late
 * (doc-cache.ts, rule 3). Chrome has left an open with no event at all; the
 * page waited for it and never showed its doc. Time is injected.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { cachedDocs } from '../src/doc-cache-boot.ts';
import { STORE_WAIT_MS } from '../src/doc-cache-db.ts';
import {
  CACHE_WHO_KEY,
  type CachedDoc,
  clearDocCache,
  openDocCacheStore,
  settleCacheIdentity,
} from '../src/doc-cache.ts';
import type { DocMeta } from '../src/mount-context.ts';

const META = { docType: 'markdown', sourceUrl: '/x.md', workspaceId: 'w-1' } as unknown as DocMeta;

/** A request that succeeds in a later task, as IndexedDB's do. */
function answered<T>(result: T): IDBRequest<T> {
  const r = { result, onsuccess: null, onerror: null } as unknown as IDBRequest<T>;
  queueMicrotask(() => r.onsuccess?.(new Event('success')));
  return r;
}

/** Databases whose opens say nothing until `wake`, over plain maps. */
function sleepyIdb() {
  const data = new Map<string, Map<string, unknown>>();
  const asleep: Array<() => void> = [];
  const open = (name: string) => {
    const rows = data.get(name) ?? new Map<string, unknown>();
    data.set(name, rows);
    const store = {
      get: (k: string) => answered(rows.get(JSON.stringify(k))),
      put: (v: unknown, k: unknown) => {
        rows.set(JSON.stringify(k), v);
        return answered(k);
      },
      clear: () => answered(rows.clear()),
      count: () => answered(rows.size),
      openCursor: () => answered(null),
    };
    const db = {
      objectStoreNames: { contains: () => true },
      transaction: () => ({ objectStore: () => store, commit: () => {} }),
    };
    const r = { result: db, onsuccess: null as ((e: Event) => void) | null };
    asleep.push(() => r.onsuccess?.(new Event('success')));
    return r;
  };
  return {
    idb: { open } as unknown as IDBFactory,
    data,
    wake: () => {
      for (const fn of asleep.splice(0)) fn();
    },
  };
}

function storageFor(who: string) {
  const m = new Map([[CACHE_WHO_KEY, who]]);
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IDBKeyRange', { bound: () => ({}) });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('a database that never answers', () => {
  it('leaves the doc to mount from the server', async () => {
    const { idb } = sleepyIdb();
    const docs = cachedDocs({
      store: openDocCacheStore(idb),
      who: Promise.resolve('anon'),
      readMeta: async () => META,
      fallbackMeta: () => META,
      connect: () => {
        throw new Error('not reached');
      },
      onCopyRefused: () => {},
    });
    const mounted = vi.fn();
    void docs.fetchMeta('d1').then(mounted);
    await vi.advanceTimersByTimeAsync(STORE_WAIT_MS);
    expect(mounted).toHaveBeenCalledWith(META);
  });

  it('holds neither a new identity nor a sign-out, and leaves the old copies to the next page', async () => {
    const { idb } = sleepyIdb();
    const storage = storageFor('user:alice');
    const settled = vi.fn();
    const signedOut = vi.fn();
    void settleCacheIdentity('user:bob', storage, openDocCacheStore(idb)).then(settled);
    void clearDocCache(openDocCacheStore(idb), storageFor('user:alice')).then(signedOut);
    await vi.advanceTimersByTimeAsync(STORE_WAIT_MS);
    expect(settled).toHaveBeenCalledWith('user:bob');
    expect(signedOut).toHaveBeenCalled();
    expect(storage.getItem(CACHE_WHO_KEY)).toBe('user:alice');
  });
});

describe('a sign-out the databases did not answer', () => {
  it("leaves the old reader's copies to nobody, offline included, and to the next page to clear", async () => {
    const { idb, data, wake } = sleepyIdb();
    const storage = storageFor('user:alice');
    void clearDocCache(openDocCacheStore(idb), storage);
    await vi.advanceTimersByTimeAsync(STORE_WAIT_MS);
    // Offline, so no session says who this is.
    expect(await settleCacheIdentity(null, storage, null)).not.toBe('user:alice');
    // Bob signs in elsewhere and keeps a copy before the old clear wakes.
    await settleCacheIdentity('user:bob', storage, null);
    data.get('cw-doc-cache')?.set('"d1"', 'riverbend');
    wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(data.get('cw-doc-cache')?.size).toBe(1);
  });
});

describe('a database that answers after the page gave up', () => {
  /** A copy of `doc`, confirmed by a server that held `server`. */
  const copyOf = (doc: Y.Doc, server: Y.Doc): CachedDoc => ({
    who: 'user:bob',
    state: Y.encodeStateAsUpdate(doc),
    serverStateVector: Y.encodeStateVector(server),
    meta: META,
    savedAt: 1,
  });
  const docSaying = (text: string, from?: Y.Doc): Y.Doc => {
    const d = new Y.Doc();
    if (from) Y.applyUpdate(d, Y.encodeStateAsUpdate(from));
    d.getText('t').insert(0, text);
    return d;
  };
  /** What the store holds for d1 once a page that gave up on reading `old`
   *  has written `next` to it. */
  const writtenOver = async (old: CachedDoc, next: CachedDoc): Promise<string> => {
    const { idb, data, wake } = sleepyIdb();
    const store = openDocCacheStore(idb);
    data.get('cw-doc-cache')?.set('"d1"', old);
    const read = vi.fn();
    void store?.get('d1').then(read);
    await vi.advanceTimersByTimeAsync(STORE_WAIT_MS);
    expect(read).toHaveBeenCalledWith(null);
    void store?.put('d1', next);
    wake();
    await vi.advanceTimersByTimeAsync(0);
    const kept = new Y.Doc();
    Y.applyUpdate(kept, (data.get('cw-doc-cache')?.get('"d1"') as CachedDoc).state);
    return kept.getText('t').toString();
  };

  it('keeps the offline edits of a copy the page never read', async () => {
    const server = docSaying('harborlight');
    const offline = docSaying('riverbend ', server);
    expect(await writtenOver(copyOf(offline, server), copyOf(server, server))).toBe(
      'riverbend harborlight',
    );
  });

  it('drops that copy when the server has since shed its history', async () => {
    const before = docSaying('harborlight');
    const rebuilt = docSaying('harborlight');
    expect(await writtenOver(copyOf(before, before), copyOf(rebuilt, rebuilt))).toBe('harborlight');
  });

  it("leaves another tab's copies alone once that tab has recorded who they are", async () => {
    const { idb, data, wake } = sleepyIdb();
    const storage = storageFor('user:alice');
    void settleCacheIdentity('anon', storage, openDocCacheStore(idb));
    await vi.advanceTimersByTimeAsync(STORE_WAIT_MS);
    storage.setItem(CACHE_WHO_KEY, 'user:bob');
    data.get('cw-doc-cache')?.set('"d1"', 'riverbend');
    wake();
    await vi.advanceTimersByTimeAsync(0);
    expect([...(data.get('cw-doc-cache')?.values() ?? [])]).toEqual(['riverbend']);
    expect(storage.getItem(CACHE_WHO_KEY)).toBe('user:bob');
  });

  it("clears the old identity's copies first, then keeps what this page wrote", async () => {
    const { idb, data, wake } = sleepyIdb();
    const store = openDocCacheStore(idb);
    data.get('cw-doc-cache')?.set('old', 'harborlight');
    data.get('cw-doc-cache-updates')?.set('old', 'harborlight');
    const storage = storageFor('user:alice');
    void settleCacheIdentity('user:bob', storage, store);
    await vi.advanceTimersByTimeAsync(STORE_WAIT_MS);
    const ydoc = new Y.Doc();
    const copy = copyOf(ydoc, ydoc);
    void store?.put('d1', copy);
    store?.append('d2', 'user:bob', copy.state);
    wake();
    await vi.advanceTimersByTimeAsync(0);
    expect([...(data.get('cw-doc-cache')?.values() ?? [])]).toEqual([copy]);
    expect([...(data.get('cw-doc-cache-updates')?.values() ?? [])]).toEqual([
      { who: 'user:bob', update: copy.state },
    ]);
    expect(storage.getItem(CACHE_WHO_KEY)).toBe('user:bob');
  });
});
