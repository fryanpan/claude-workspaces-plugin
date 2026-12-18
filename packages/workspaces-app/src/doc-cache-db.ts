/**
 * One IndexedDB database as the doc copy uses it (`doc-cache.ts`): one store,
 * opened lazily, where every failure reads as null. An open that says nothing
 * is a failure too. Chrome was seen to leave one with no event at all, and
 * the doc page, which reads its copy before it mounts, waited on it for good.
 */

/** How long a page waits on a silent database: as for a silent session. */
export const STORE_WAIT_MS = 4_000;

function done<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

/** `p`, or null once it has gone unanswered for `STORE_WAIT_MS`. */
export function withinStoreWait<T>(p: Promise<T>): Promise<T | null> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(null), STORE_WAIT_MS);
    p.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

export interface Entry {
  key: IDBValidKey;
  value: unknown;
}

type Run = <T>(
  mode: IDBTransactionMode,
  fn: (s: IDBObjectStore) => IDBRequest<T>,
) => Promise<T | null>;

/**
 * One database with one store, opened lazily; every failure reads as null.
 * `run` waits for the open, so a write to a database that opens late still
 * lands. `read` and `entries` are what a page mounts on: they give up on it.
 */
export function openOne(
  idb: IDBFactory,
  name: string,
  store: string,
  upgrade: (db: IDBDatabase) => void,
): {
  run: Run;
  read: Run;
  /** Write over what `key` holds, made from it, in one transaction: another
   *  tab's write cannot land between the two. Null when nothing was written. */
  replace: (key: IDBValidKey, make: (old: unknown) => unknown) => Promise<IDBValidKey | null>;
  now: () => IDBDatabase | null;
  ready: Promise<unknown>;
  entries: (range: IDBKeyRange) => Promise<Entry[]>;
} {
  let ready: IDBDatabase | null = null;
  let db: Promise<IDBDatabase | null>;
  try {
    const open = idb.open(name, 1);
    open.onupgradeneeded = () => upgrade(open.result);
    db = done(open).then(
      (d) => {
        // A database somebody created without the store reads as none.
        ready = d.objectStoreNames.contains(store) ? d : null;
        return ready;
      },
      () => null,
    );
  } catch {
    db = Promise.resolve(null);
  }
  const inTime = withinStoreWait(db);
  /** The database a read uses: one that opened late serves the reads after. */
  const readable = async (): Promise<IDBDatabase | null> => ready ?? (await inTime);
  const runOn =
    (from: () => Promise<IDBDatabase | null>): Run =>
    async (mode, fn) => {
      try {
        const d = await from();
        if (!d) return null;
        return await done(fn(d.transaction(store, mode).objectStore(store)));
      } catch {
        return null;
      }
    };
  const replace = async (
    key: IDBValidKey,
    make: (old: unknown) => unknown,
  ): Promise<IDBValidKey | null> => {
    try {
      const s = (await db)?.transaction(store, 'readwrite').objectStore(store);
      if (!s) return null;
      const old = await done(s.get(key));
      return await done(s.put(make(old), key));
    } catch {
      return null;
    }
  };
  /** Every key and value in `range`, read in one transaction. */
  const entries = async (range: IDBKeyRange): Promise<Entry[]> => {
    try {
      const d = await readable();
      if (!d) return [];
      const cursor = d.transaction(store, 'readonly').objectStore(store).openCursor(range);
      return await new Promise<Entry[]>((resolve, reject) => {
        const out: Entry[] = [];
        cursor.onsuccess = () => {
          const c = cursor.result;
          if (!c) return resolve(out);
          out.push({ key: c.primaryKey, value: c.value });
          c.continue();
        };
        cursor.onerror = () => reject(cursor.error);
      });
    } catch {
      return [];
    }
  };
  return {
    run: runOn(() => db),
    read: runOn(readable),
    replace,
    now: () => ready,
    ready: db,
    entries,
  };
}
