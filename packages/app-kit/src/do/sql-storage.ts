/**
 * The core's `CollabStorage` over a SQLite-backed Durable Object's
 * `ctx.storage`. Both are synchronous, so the core saves inside the
 * message that changed the doc and nothing waits on a timer an eviction
 * could drop.
 */
import type { CollabStorage } from '../collab/index.ts';

/** The slice of `SqlStorage` used here. */
export interface SqlLike {
  exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, unknown>[] };
}

/** The slice of `DurableObjectStorage` used here: its SQL and the
 *  synchronous transaction that rolls every statement back if one throws. */
export interface SqlStorageLike {
  sql: SqlLike;
  transactionSync<T>(fn: () => T): T;
}

const TABLE = 'cw_collab_docs';
const PARTS = 'cw_collab_doc_parts';
/** The largest piece of a doc's state one row holds. Durable Object SQLite
 *  refuses a value or row over 2 MB, and a whole doc can outgrow that, so a
 *  state is kept as pieces of at most 1 MiB. */
export const SQL_PART_BYTES = 1024 * 1024;

const bytesOf = (v: unknown): Uint8Array | null => {
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (v instanceof Uint8Array) return v;
  return null;
};

/**
 * Pass `ctx.storage`, so a doc's pieces are written in one transaction: a
 * write that fails partway leaves the state it replaced. A bare
 * `ctx.storage.sql` is still read, for apps written against 0.4.0, but
 * without a transaction a failed write can leave the doc in neither state.
 */
export function sqlCollabStorage(storage: SqlStorageLike | SqlLike): CollabStorage {
  const sql = 'exec' in storage ? storage : storage.sql;
  const atomic = <T>(fn: () => T): T =>
    'transactionSync' in storage ? storage.transactionSync(fn) : fn();
  // `cw_collab_docs` holds states saved whole by earlier versions; a state
  // in pieces wins over it, and the next write moves it to pieces.
  sql.exec(`CREATE TABLE IF NOT EXISTS ${TABLE} (id TEXT PRIMARY KEY, state BLOB NOT NULL)`);
  sql.exec(
    `CREATE TABLE IF NOT EXISTS ${PARTS} (id TEXT NOT NULL, n INTEGER NOT NULL, part BLOB NOT NULL, PRIMARY KEY (id, n))`,
  );
  return {
    read(docId) {
      const rows = sql.exec(`SELECT part FROM ${PARTS} WHERE id = ? ORDER BY n`, docId).toArray();
      if (rows.length > 0) {
        const parts = rows.map((r) => bytesOf(r.part) ?? new Uint8Array(0));
        const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
        let at = 0;
        for (const p of parts) {
          out.set(p, at);
          at += p.length;
        }
        return out;
      }
      const row = sql.exec(`SELECT state FROM ${TABLE} WHERE id = ?`, docId).toArray()[0];
      const state = bytesOf(row?.state);
      return state ? state.slice() : null;
    },
    write(docId, state) {
      // One transaction: an INSERT that throws partway (a value over the
      // limit, a full disk) rolls the DELETE back with it, so the old
      // pieces stay and a reader never sees some old and some new.
      atomic(() => {
        sql.exec(`DELETE FROM ${PARTS} WHERE id = ?`, docId);
        for (let n = 0, at = 0; at < state.length || n === 0; n++, at += SQL_PART_BYTES) {
          sql.exec(
            `INSERT INTO ${PARTS} (id, n, part) VALUES (?, ?, ?)`,
            docId,
            n,
            state.subarray(at, at + SQL_PART_BYTES),
          );
        }
        sql.exec(`DELETE FROM ${TABLE} WHERE id = ?`, docId);
      });
    },
  };
}

const KV_TABLE = 'cw_collab_kv';

/** A synchronous key-value store over `ctx.storage.sql`, one namespace per
 *  caller: `markdownFileRoom`'s `state` in a Durable Object. */
export function sqlKeyValue(
  sql: SqlLike,
  namespace: string,
): { read(key: string): string | null; write(key: string, value: string): void } {
  sql.exec(
    `CREATE TABLE IF NOT EXISTS ${KV_TABLE} (ns TEXT NOT NULL, k TEXT NOT NULL, v TEXT NOT NULL, PRIMARY KEY (ns, k))`,
  );
  return {
    read(key) {
      const row = sql
        .exec(`SELECT v FROM ${KV_TABLE} WHERE ns = ? AND k = ?`, namespace, key)
        .toArray()[0];
      return typeof row?.v === 'string' ? row.v : null;
    },
    write(key, value) {
      sql.exec(
        `INSERT INTO ${KV_TABLE} (ns, k, v) VALUES (?, ?, ?)
         ON CONFLICT(ns, k) DO UPDATE SET v = excluded.v`,
        namespace,
        key,
        value,
      );
    },
  };
}

/** The slice of `DurableObjectStorage` an alarm needs. */
export interface AlarmStorage {
  setAlarm(scheduledTime: number): unknown;
}

/**
 * A debounce that survives eviction: each call moves the Durable Object's
 * one alarm to `ms` from now, and the object's `alarm()` handler does the
 * work (`markdownFileRoom`'s `flush`). An evicted object is woken for it.
 */
export function alarmSchedule(
  storage: AlarmStorage,
  now: () => number = Date.now,
): (ms: number) => void {
  return (ms) => {
    void storage.setAlarm(now() + ms);
  };
}
