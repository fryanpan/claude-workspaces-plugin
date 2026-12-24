/**
 * The links and connections of one app, in its Durable Object's SQLite, so
 * both outlive the object's hibernation.
 *
 * Every call here is synchronous. A Durable Object can take another request
 * while one waits on a promise, so whatever must happen once (spending a
 * link) is decided and written in one call, inside one transaction.
 *
 * A dead link is kept for at least an hour after it was made, so its holder is
 * told what happened to it rather than "unknown", but only an owner's newest
 * few are, so nobody can fill the storage by making links.
 */
import type { SqlStorageLike } from '../do/sql-storage.ts';

const LINKS = 'cw_agent_links';
const GRANTS = 'cw_agent_grants';
const REMEMBER_MS = 60 * 60_000;
/** The most links kept for one owner. */
const LINKS_KEPT = 5;

/** Why a link stopped working before its time. */
export type DeadLink = 'used' | 'replaced' | 'cancelled';

export interface LinkRow {
  app: string;
  owner: string;
  /** Already cleaned for printing; empty when the owner has no name. */
  ownerName: string;
  rights: string[];
  /** The latest moment the agent may have access. */
  endsAt: number;
  /** When the link itself stops working. */
  expiresAt: number;
  /** The secret it was made under. */
  epoch: string;
  dead: DeadLink | null;
}

export interface GrantRow {
  app: string;
  owner: string;
  ownerName: string;
  grant: string;
  agent: string;
  rights: string[];
  createdAt: number;
  provenAt: number | null;
  expiresAt: number;
  epoch: string;
}

type Row = Record<string, unknown>;

const linkOf = (r: Row): LinkRow => ({
  app: String(r.app),
  owner: String(r.owner),
  ownerName: String(r.owner_name),
  rights: JSON.parse(String(r.rights)) as string[],
  endsAt: Number(r.ends_at),
  expiresAt: Number(r.expires_at),
  epoch: String(r.epoch),
  dead: r.dead === null ? null : (String(r.dead) as DeadLink),
});

const grantOf = (r: Row): GrantRow => ({
  app: String(r.app),
  owner: String(r.owner),
  ownerName: String(r.owner_name),
  grant: String(r.grant_id),
  agent: String(r.agent),
  rights: JSON.parse(String(r.rights)) as string[],
  createdAt: Number(r.created_at),
  provenAt: r.proven_at === null ? null : Number(r.proven_at),
  expiresAt: Number(r.expires_at),
  epoch: String(r.epoch),
});

export interface ConnectStore {
  /** Keep a new link, and end the owner's earlier one. */
  addLink(hash: string, link: Omit<LinkRow, 'dead'>, now: number): void;
  link(hash: string): LinkRow | null;
  /** End the owner's unspent links. */
  cancelLinks(app: string, owner: string): void;
  /** Mark a link used and keep the connection it made, if `usable` still
   *  says yes to the link as it is now. The owner's earlier connection is
   *  returned; `null` means the link was refused and nothing changed. */
  spend(
    hash: string,
    grant: GrantRow,
    usable: (link: LinkRow | null) => boolean,
  ): { replaced: GrantRow | null } | null;
  grant(app: string, owner: string): GrantRow | null;
  /** Record the first use. True the one time it was not already recorded. */
  prove(grantId: string, now: number): boolean;
  removeGrant(app: string, owner: string): GrantRow | null;
  /** Remove and return every connection past its time or made under another
   *  secret, and forget links nobody will ask about. */
  sweep(app: string, epoch: string, now: number): GrantRow[];
  /** When the next connection expires. */
  nextExpiry(app: string): number | null;
}

export function connectStore(storage: SqlStorageLike): ConnectStore {
  const run = (query: string, ...bindings: unknown[]): Row[] =>
    storage.sql.exec(query, ...bindings).toArray();
  run(
    `CREATE TABLE IF NOT EXISTS ${LINKS} (hash TEXT PRIMARY KEY, app TEXT NOT NULL,
      owner TEXT NOT NULL, owner_name TEXT NOT NULL, rights TEXT NOT NULL,
      ends_at INTEGER NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      epoch TEXT NOT NULL, dead TEXT)`,
  );
  run(`CREATE INDEX IF NOT EXISTS ${LINKS}_owner ON ${LINKS} (app, owner, created_at)`);
  run(
    `CREATE TABLE IF NOT EXISTS ${GRANTS} (app TEXT NOT NULL, owner TEXT NOT NULL,
      owner_name TEXT NOT NULL, grant_id TEXT NOT NULL UNIQUE, agent TEXT NOT NULL,
      rights TEXT NOT NULL, created_at INTEGER NOT NULL, proven_at INTEGER,
      expires_at INTEGER NOT NULL, epoch TEXT NOT NULL, PRIMARY KEY (app, owner))`,
  );

  const link = (hash: string): LinkRow | null => {
    const row = run(`SELECT * FROM ${LINKS} WHERE hash = ?`, hash)[0];
    return row ? linkOf(row) : null;
  };
  const grant = (app: string, owner: string): GrantRow | null => {
    const row = run(`SELECT * FROM ${GRANTS} WHERE app = ? AND owner = ?`, app, owner)[0];
    return row ? grantOf(row) : null;
  };
  const endLinks = (app: string, owner: string, why: DeadLink): void => {
    run(
      `UPDATE ${LINKS} SET dead = ? WHERE app = ? AND owner = ? AND dead IS NULL`,
      why,
      app,
      owner,
    );
  };
  const removeGrant = (app: string, owner: string): GrantRow | null => {
    const row = grant(app, owner);
    if (row) run(`DELETE FROM ${GRANTS} WHERE app = ? AND owner = ?`, app, owner);
    return row;
  };
  const forgetLinks = (now: number): void => {
    run(`DELETE FROM ${LINKS} WHERE created_at < ?`, now - REMEMBER_MS);
  };

  return {
    link,
    grant,
    removeGrant,
    addLink(hash, l, now) {
      storage.transactionSync(() => {
        forgetLinks(now);
        endLinks(l.app, l.owner, 'replaced');
        run(
          `INSERT INTO ${LINKS} (hash, app, owner, owner_name, rights, ends_at, created_at,
            expires_at, epoch, dead) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
          hash,
          l.app,
          l.owner,
          l.ownerName,
          JSON.stringify(l.rights),
          l.endsAt,
          now,
          l.expiresAt,
          l.epoch,
        );
        run(
          `DELETE FROM ${LINKS} WHERE app = ? AND owner = ? AND hash NOT IN (
            SELECT hash FROM ${LINKS} WHERE app = ? AND owner = ?
            ORDER BY created_at DESC, rowid DESC LIMIT ${LINKS_KEPT})`,
          l.app,
          l.owner,
          l.app,
          l.owner,
        );
      });
    },
    cancelLinks(app, owner) {
      endLinks(app, owner, 'cancelled');
    },
    spend(hash, g, usable) {
      return storage.transactionSync(() => {
        if (!usable(link(hash))) return null;
        run(`UPDATE ${LINKS} SET dead = 'used' WHERE hash = ?`, hash);
        const replaced = removeGrant(g.app, g.owner);
        run(
          `INSERT INTO ${GRANTS} (app, owner, owner_name, grant_id, agent, rights, created_at,
            proven_at, expires_at, epoch) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
          g.app,
          g.owner,
          g.ownerName,
          g.grant,
          g.agent,
          JSON.stringify(g.rights),
          g.createdAt,
          g.expiresAt,
          g.epoch,
        );
        return { replaced };
      });
    },
    prove(grantId, now) {
      return (
        run(
          `UPDATE ${GRANTS} SET proven_at = ? WHERE grant_id = ? AND proven_at IS NULL
            RETURNING grant_id`,
          now,
          grantId,
        ).length > 0
      );
    },
    sweep(app, epoch, now) {
      return storage.transactionSync(() => {
        forgetLinks(now);
        return run(
          `DELETE FROM ${GRANTS} WHERE app = ? AND (expires_at <= ? OR epoch <> ?) RETURNING *`,
          app,
          now,
          epoch,
        ).map(grantOf);
      });
    },
    nextExpiry(app) {
      const at = run(`SELECT MIN(expires_at) AS at FROM ${GRANTS} WHERE app = ?`, app)[0]?.at;
      return typeof at === 'number' ? at : null;
    },
  };
}
