/**
 * When a board's copy is written to this device, and how many are kept.
 *
 * The cadence is driven on the module itself with its timers advanced by
 * hand; the cap on the real store over a stand-in database.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { FIRST_WRITE_MS, WRITE_EVERY_MS, boardDeviceCopy } from '../src/board/board-device-copy.ts';
import {
  CACHE_WHO_KEY,
  type CachedDoc,
  type DocCacheStore,
  MAX_CACHED_DOCS,
  MAX_KEPT_BOARDS,
  boardCopyKey,
  clearDocCache,
  openDocCacheStore,
} from '../src/doc-cache.ts';
import { fakeStorage } from './boot-harness.ts';

const ALICE = { authenticated: true, user: { id: 'u-alice', name: 'Alice' } };

function page(session: unknown = ALICE) {
  const puts: { key: string; doc: CachedDoc }[] = [];
  const deleted: string[] = [];
  const store: DocCacheStore = {
    get: async () => null,
    put: async (key, doc) => void puts.push({ key, doc }),
    append: () => {},
    flush: () => {},
    delete: async (key) => void deleted.push(key),
    clear: async () => {},
  };
  const storage = fakeStorage({ [CACHE_WHO_KEY]: 'user:u-alice' });
  const ydoc = new Y.Doc();
  const events = new EventTarget();
  let whole = false;
  let tell = (): void => {};
  boardDeviceCopy({
    workspaceId: 'w-harbor',
    store,
    storage,
    session: Promise.resolve(session),
    record: Promise.resolve({ workspace: {} }),
    ask: async () => null,
    seed: {
      serverStateIn: () => whole,
      onServerState: (cb) => {
        tell = cb;
      },
    },
    client: { ydoc, onStatus: () => {} },
    page: events,
    onChange: () => {},
  });
  return {
    puts,
    deleted,
    store,
    storage,
    ydoc,
    events,
    rename: (title: string) => ydoc.getMap('tasks').set('t-1', { id: 't-1', title }),
    synced: () => {
      whole = true;
      tell();
    },
  };
}
const titleIn = (state: Uint8Array | undefined): unknown => {
  const doc = new Y.Doc();
  if (state) Y.applyUpdate(doc, state);
  return (doc.getMap('tasks').get('t-1') as { title?: string } | undefined)?.title;
};
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe('writing a board to this device', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('waits for the load to be over, then writes once an interval however often it changes', async () => {
    const p = page();
    p.rename('Survey the pilings');
    p.synced();
    await pass(FIRST_WRITE_MS - 1);
    expect(p.puts).toHaveLength(0);
    await pass(1);
    expect(p.puts).toHaveLength(1);
    expect(p.puts[0]?.key).toBe('ws:w-harbor');
    expect(p.puts[0]?.doc.who).toBe('user:u-alice');
    expect(titleIn(p.puts[0]?.doc.state)).toBe('Survey the pilings');

    for (let i = 0; i < 20; i++) p.rename(`Survey pier ${i}`);
    await pass(WRITE_EVERY_MS - 1);
    expect(p.puts).toHaveLength(1);
    await pass(1);
    expect(p.puts).toHaveLength(2);
    expect(titleIn(p.puts[1]?.doc.state)).toBe('Survey pier 19');
    // Nothing changed since: nothing to write.
    await pass(WRITE_EVERY_MS * 3);
    p.events.dispatchEvent(new Event('pagehide'));
    expect(p.puts).toHaveLength(2);
  });

  it('writes what changed when the page is left', async () => {
    const p = page();
    p.rename('Survey the pilings');
    p.synced();
    await pass(0);
    p.events.dispatchEvent(new Event('pagehide'));
    expect(p.puts).toHaveLength(1);
    await pass(FIRST_WRITE_MS);
    expect(p.puts).toHaveLength(1);
  });

  it('writes nothing before the whole state is in', async () => {
    const p = page();
    p.rename('One change, sent alone');
    await pass(WRITE_EVERY_MS);
    p.events.dispatchEvent(new Event('pagehide'));
    expect(p.puts).toHaveLength(0);
  });

  it('writes nothing for a reader the session did not name', async () => {
    const p = page(null);
    p.rename('Survey the pilings');
    p.synced();
    await pass(WRITE_EVERY_MS);
    expect(p.puts).toHaveLength(0);
  });

  it('writes nothing after a sign-out, here or in another tab', async () => {
    const p = page();
    p.rename('Survey the pilings');
    p.synced();
    await pass(0);
    await clearDocCache(p.store, p.storage);
    await pass(WRITE_EVERY_MS);
    p.events.dispatchEvent(new Event('pagehide'));
    expect(p.puts).toHaveLength(0);
  });

  it('deletes a board retired while it was open, and writes it no more', async () => {
    const p = page();
    p.ydoc.getMap('workspace').set('retiredAt', 1);
    p.synced();
    await pass(FIRST_WRITE_MS);
    expect(p.puts).toHaveLength(0);
    expect(p.deleted).toEqual(['ws:w-harbor']);
  });
});

/** A database over plain maps, with the index the cap reads. */
function database() {
  const data = new Map<string, Map<string, CachedDoc>>();
  const answered = <T>(result: T) => {
    const r = { result, onsuccess: null as (() => void) | null };
    queueMicrotask(() => r.onsuccess?.());
    return r;
  };
  const open = (name: string) => {
    const rows = data.get(name) ?? new Map<string, CachedDoc>();
    data.set(name, rows);
    const store = {
      get: (k: string) => answered(rows.get(k)),
      put: (v: CachedDoc, k: string) => {
        rows.set(k, v);
        return answered(k);
      },
      delete: (k: string) => answered(rows.delete(k)),
      clear: () => answered(rows.clear()),
      count: () => answered(rows.size),
      openCursor: () => answered(null),
      index: () => ({
        getAllKeys: () =>
          answered([...rows].sort((a, b) => a[1].savedAt - b[1].savedAt).map(([k]) => k)),
      }),
    };
    return answered({
      objectStoreNames: { contains: () => true },
      transaction: () => ({ objectStore: () => store, commit: () => {} }),
    });
  };
  return {
    idb: { open } as unknown as IDBFactory,
    kept: () => [...(data.get('cw-doc-cache') ?? [])],
  };
}

describe('how many copies are kept', () => {
  const copy = (savedAt: number): CachedDoc => {
    const doc = new Y.Doc();
    return {
      who: 'user:u-alice',
      state: Y.encodeStateAsUpdate(doc),
      serverStateVector: Y.encodeStateVector(doc),
      meta: { docType: 'code', sourceUrl: '', workspaceId: '', relPath: '', diffTarget: '' },
      savedAt,
    };
  };

  it('drops the oldest boards past their cap, and no doc for them', async () => {
    const { idb, kept } = database();
    const store = openDocCacheStore(idb);
    if (!store) throw new Error('no store');
    // The docs are older than every board, and stay.
    for (let i = 0; i < MAX_CACHED_DOCS; i++) await store.put(`d-${i}`, copy(i));
    for (let i = 0; i < MAX_KEPT_BOARDS + 2; i++) {
      await store.put(boardCopyKey(`w-${i}`), copy(1_000 + i));
    }
    const keys = () => kept().map(([k]) => k);
    await vi.waitFor(() => {
      expect(keys().filter((k) => k.startsWith('ws:'))).toHaveLength(MAX_KEPT_BOARDS);
    });
    expect(keys()).not.toContain('ws:w-0');
    expect(keys()).not.toContain('ws:w-1');
    expect(keys().filter((k) => k.startsWith('d-'))).toHaveLength(MAX_CACHED_DOCS);

    await store.put('d-new', copy(5_000));
    await vi.waitFor(() => expect(keys()).not.toContain('d-0'));
    expect(keys().filter((k) => k.startsWith('ws:'))).toHaveLength(MAX_KEPT_BOARDS);
  });
});
