/**
 * The core's `CollabStorage` over a SQLite-backed Durable Object's
 * `ctx.storage.sql`. Both are synchronous, so the core saves inside the
 * message that changed the doc and nothing waits on a timer an eviction
 * could drop.
 */
import type { CollabStorage } from '../collab/index.ts';

/** The slice of `SqlStorage` used here. */
export interface SqlLike {
  exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, unknown>[] };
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

export function sqlCollabStorage(sql: SqlLike): CollabStorage {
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
      // Synchronous statements with no await between them commit together,
      // so a reader never sees half of the old pieces and half of the new.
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
