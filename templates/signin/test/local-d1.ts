import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { D1Database, D1Result } from '@cloudflare/workers-types';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

export interface LocalDatabase {
  binding: D1Database;
  dispose: () => Promise<void>;
}

/** The part of Miniflare used here. It comes with wrangler, not by itself. */
interface Miniflare {
  ready: Promise<URL>;
  dispose(): Promise<void>;
}
interface MiniflareModule {
  Miniflare: new (options: unknown) => Miniflare;
  convertV4MiniflareOptions(options: object): unknown;
}

/** Runs what it is sent on the real D1 binding and answers what D1 answered. */
const WORKER = `export default {
  async fetch(request, env) {
    const { exec, statements, batch } = await request.json();
    try {
      if (exec !== undefined) return Response.json({ results: [await env.DB.exec(exec)] });
      const bound = statements.map((s) => env.DB.prepare(s.sql).bind(...s.params));
      const results = batch ? await env.DB.batch(bound) : [await bound[0].all()];
      return Response.json({ results });
    } catch (err) {
      return Response.json({ error: String(err && err.message) });
    }
  },
};`;

/**
 * A fresh, in-memory D1 run by workerd: the same SQLite engine `wrangler dev
 * --local` uses. Nothing is persisted and no remote binding is ever contacted.
 *
 * Wrangler's own `getPlatformProxy` gives the same database, but it loads all
 * of wrangler (over a second per test file) and makes each `prepare` and
 * `bind` a blocking round trip to workerd. Here a query is one request.
 * `worker.test.ts` is the file that runs wrangler itself, on `wrangler.jsonc`.
 */
export async function localDatabase(opts: { applyMigrations: boolean }): Promise<LocalDatabase> {
  const { Miniflare, convertV4MiniflareOptions } = await loadMiniflare();
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      name: 'local-d1',
      modules: true,
      script: WORKER,
      compatibilityDate: '2026-11-01',
      d1Databases: { DB: 'local-d1' },
      host: '127.0.0.1',
      port: 0,
    }),
  );
  const binding = overHttp((await mf.ready).origin);
  if (opts.applyMigrations) {
    for (const statements of migrationStatements()) {
      await binding.batch(statements.map((sql) => binding.prepare(sql)));
    }
  }
  return { binding, dispose: () => mf.dispose() };
}

function loadMiniflare(): Promise<MiniflareModule> {
  const wrangler = createRequire(import.meta.url).resolve('wrangler');
  const path = createRequire(wrangler).resolve('miniflare');
  return import(/* @vite-ignore */ pathToFileURL(path).href) as Promise<MiniflareModule>;
}

interface Statement {
  sql: string;
  params: unknown[];
}

/** The D1 client API, each call one request to the Worker above. */
function overHttp(origin: string): D1Database {
  const send = async (body: object): Promise<D1Result[]> => {
    const res = await fetch(origin, { method: 'POST', body: JSON.stringify(body) });
    const { results, error } = (await res.json()) as { results: D1Result[]; error?: string };
    if (error !== undefined) throw new Error(error);
    return results;
  };
  const one = async (statement: Statement): Promise<D1Result> => {
    const [result] = await send({ statements: [statement] });
    if (!result) throw new Error('the local D1 answered nothing');
    return result;
  };
  const prepare = (sql: string, params: unknown[] = []) => ({
    sql,
    params,
    bind(...values: unknown[]) {
      // D1 refuses these too. JSON would turn them into null and hide it.
      const bad = values.find(
        (v) => v !== null && !['string', 'number', 'boolean'].includes(typeof v),
      );
      if (bad !== undefined || values.includes(undefined)) {
        throw new Error(`D1_TYPE_ERROR: Type '${typeof bad}' not supported for value '${bad}'`);
      }
      return prepare(sql, values);
    },
    all: () => one({ sql, params }),
    run: () => one({ sql, params }),
    async first(column?: string) {
      const row = (await one({ sql, params })).results[0] as Record<string, unknown> | undefined;
      return (column === undefined ? row : row?.[column]) ?? null;
    },
  });
  const binding = {
    prepare: (sql: string) => prepare(sql),
    batch: (statements: Statement[]) =>
      send({ batch: true, statements: statements.map(({ sql, params }) => ({ sql, params })) }),
    exec: async (sql: string) => (await send({ exec: sql }))[0],
  };
  return binding as unknown as D1Database;
}

/** Each migration file in order, split into statements, as wrangler applies them. */
function migrationStatements(): string[][] {
  const dir = join(ROOT, 'migrations');
  return readdirSync(dir)
    .filter((name) => name.endsWith('.sql'))
    .sort()
    .map((name) =>
      readFileSync(join(dir, name), 'utf8')
        .replace(/^\s*--.*$/gm, '')
        .split(';')
        .map((sql) => sql.trim())
        .filter((sql) => sql.length > 0),
    );
}
