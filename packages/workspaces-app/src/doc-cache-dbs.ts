/**
 * The doc copies' two databases, who they belong to, and clearing them.
 *
 * Apart from `doc-cache.ts` so that a page with no doc on it can clear them at
 * sign-out without loading Yjs (`account/sign-out.ts`).
 */
import { openOne, withinStoreWait } from './doc-cache-db.ts';
import { keptDocs } from './doc-early-read.ts';

export const DOCS_STORE = 'docs';
/**
 * The appended edits live in a database of their own, so adding them needed
 * no version upgrade of `cw-doc-cache`: a tab still open on the old bundle
 * holds that database open, and an upgrade would wait on it with no copy at
 * all for the new page. Keys are `[docId, pageId, n]`, so one range covers a
 * doc and each page drops only the edits it knows its full write holds.
 */
export const UPDATES_STORE = 'updates';

export type CopyDb = ReturnType<typeof openOne>;

export const openDocsDb = (idb: IDBFactory): CopyDb =>
  openOne(idb, 'cw-doc-cache', DOCS_STORE, (d) => {
    d.createObjectStore(DOCS_STORE).createIndex('savedAt', 'savedAt');
  });

export const openUpdatesDb = (idb: IDBFactory): CopyDb =>
  openOne(idb, 'cw-doc-cache-updates', UPDATES_STORE, (d) => {
    d.createObjectStore(UPDATES_STORE);
  });

/** Empty both. `still` is asked when each answers: false leaves it alone. */
export async function clearCopyDbs(
  docs: CopyDb,
  updates: CopyDb,
  still: () => boolean,
): Promise<void> {
  if (still()) keptDocs.clear();
  // Both now, so a late open runs each before what this page writes next.
  await Promise.all([
    docs.run('readwrite', (s) => (still() ? s.clear() : (s.count() as IDBRequest))),
    updates.run('readwrite', (s) => (still() ? s.clear() : (s.count() as IDBRequest))),
  ]);
}

/** What `clearDocCache` needs of a store. */
export interface ClearableCopies {
  clear(still?: () => boolean): Promise<void>;
}

/** Both databases, only to be emptied; null where the browser has none. */
function openCopies(): ClearableCopies | null {
  let idb: IDBFactory | undefined;
  try {
    idb = globalThis.indexedDB;
  } catch {}
  if (!idb) return null;
  const docs = openDocsDb(idb);
  const updates = openUpdatesDb(idb);
  return { clear: (still = () => true) => clearCopyDbs(docs, updates, still) };
}

/** Where the last identity a session confirmed is kept. */
export const CACHE_WHO_KEY = 'cw.docCache.who';

export interface WhoStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** The last identity recorded, or null when there is none to read. */
export function recordedWho(storage: WhoStorage): string | null {
  try {
    return storage.getItem(CACHE_WHO_KEY);
  } catch {
    return null;
  }
}

export function recordWho(storage: WhoStorage, who: string): void {
  try {
    storage.setItem(CACHE_WHO_KEY, who);
  } catch {}
}

/** Read on each use: a browser that blocks storage throws on reaching it. */
export const PAGE_STORAGE: WhoStorage = {
  getItem: (key) => localStorage.getItem(key),
  setItem: (key, value) => localStorage.setItem(key, value),
};

/** Recorded at sign-out. No copy is written as it by a page that knows who is
 *  reading, and any identity a session names differs from it. */
export const SIGNED_OUT = 'signed-out';

/**
 * Every copy in this browser, gone — for sign-out, from any page. Databases
 * that say nothing do not hold the sign-out: the record already names nobody,
 * so no page reads the copies left, and the next to know who is reading
 * clears them (`settleCacheIdentity`).
 */
export async function clearDocCache(
  store: ClearableCopies | null = openCopies(),
  storage: WhoStorage = PAGE_STORAGE,
): Promise<void> {
  recordWho(storage, SIGNED_OUT);
  const mine = recordedWho(storage);
  if (store) await withinStoreWait(store.clear(() => recordedWho(storage) === mine));
}
