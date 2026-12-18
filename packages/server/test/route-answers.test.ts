/**
 * What answers every address in the route table, recorded and held.
 *
 * Milestone M12 moved route families one at a time from the ordered chain
 * (now `routes/hono-app.ts`) into the Hono app (`routes/hono-front.ts`). A
 * move is correct when nothing a caller can see changes. This file is that
 * check: it drives one real request per (pattern, method) row of
 * `ROUTE_TABLE` through a running server and compares each answer with
 * `fixtures/route-answers.json`, which was generated from the same requests
 * before any family moved.
 *
 * AN ANSWER is the status, the media type, the `error` code of a JSON body,
 * the sorted top-level keys of a JSON object body (`[]` for an array), the
 * `cache-control` and `location` headers, whether a cookie is set, and the
 * HANDLER: the module and function that answered, read by
 * `route-handler-spy.ts` without any hook in production code (`chain` when
 * the chain answered inline, e.g. its final 404). Ids are replaced by their
 * parameter names, and text and timestamps are left out, so the record is
 * the same on every run. So a route answered by a different family, by
 * Hono's own 404 or 405, or by a gate that moved, changes the record even
 * when the body looks the same.
 *
 * EVERY GET ROW IS ALSO PROBED WITH HEAD. Hono answers a HEAD from a GET
 * handler by itself, so a family that moves would start answering HEAD where
 * the chain may have done something else.
 *
 * THE STATE each request meets. `:ws`, `:taskId` and `:docId` are a real
 * board, a task on it and a doc filed on it, `:setId` a folder attachment
 * on it, `:goalId` a goal band on it and `:itemId` a review item on the task
 * (all but the board built only for the rows that name one, or with the
 * probes the file would make 1,243 of each), so most rows reach their own
 * handler rather than the workspace scope's 404. Every other parameter is
 * `exampleFor`'s stand-in, which names nothing. Reads share one seed. Every
 * write (POST, PUT, DELETE) gets a seed of its own, so an
 * archive or a delete earlier in the table cannot change a later answer and
 * adding a row cannot shift the rows after it.
 *
 * REGENERATING: `CW_UPDATE_ROUTE_ANSWERS=1 bun test test/route-answers.test.ts`
 * rewrites the fixture. Do it when a row is added or removed, and read the
 * diff: any change to an existing row's answer is the thing this file exists
 * to catch, and needs its own reason in the PR body.
 *
 * Fake deployer and refresher (as `route-table-loopback.test.ts`): nothing
 * here may pull, restart or update a plugin cache.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Deployer } from '../src/deploy.ts';
import { DEFAULT_DOC_STORE_TIMINGS, DOC_STORE_TIMINGS } from '../src/doc-store-timings.ts';
import { PluginRefresher } from '../src/plugin-refresh.ts';
import { ROUTE_TABLE } from '../src/route-table-rows.ts';
import { exampleFor } from '../src/route-table.ts';
import type { ServerHandle } from '../src/server.ts';
import { boundFiles } from '../src/slow-fs.ts';
import { type RouteHandlerSpy, spyOnRouteHandlers } from './route-handler-spy.ts';
import { OFF_ROW_METHODS, offRowTemplates } from './route-off-row-probes.ts';

const FIXTURE = join(import.meta.dir, 'fixtures', 'route-answers.json');
const UPDATE = process.env.CW_UPDATE_ROUTE_ANSWERS === '1';
const READS = new Set(['GET', 'HEAD', 'OPTIONS']);
/** Seeds built at once; small enough not to flood a loaded runner. */
const SEED_BATCH = 16;

interface Seed {
  ws: string;
  /** A task on the board, for the rows that name one. */
  taskId?: string;
  /** A doc filed on the board, for the rows that name one. */
  docId?: string;
  /** A browsed folder attached to the board, for the rows that name one. */
  setId?: string;
  /** A goal band on the board, for the rows that name one. */
  goalId?: string;
  /** A review item on the task, for the rows that name one. */
  itemId?: string;
}

/**
 * The query a row's read needs to reach its handler. `GET …/attachments` is
 * only answered with `?archived=true`, the one form any caller sends
 * (`list_archived_attachments`); without it the request falls through to the
 * board's not-found page and the row records nothing about the route.
 */
const READ_QUERY: Record<string, string> = {
  '/workspaces/:ws/attachments': '?archived=true',
  // Without it the address is the board's Tasks tab, which the shell answers.
  '/workspaces/:ws/tasks': '?format=json',
  // Without it the address is the board page, which the shell answers.
  '/workspaces/:ws': '?format=json',
};

/** One request's answer, as one comparable line. */
async function answerOf(
  res: Response,
  method: string,
  normalize: (s: string) => string,
  handler: string,
): Promise<string> {
  const type = (res.headers.get('content-type') ?? '').split(';')[0]?.trim() || '-';
  const parts = [String(res.status), type];
  // A stream answers 200 and never ends, and HEAD has no body: read neither.
  if (type === 'application/json' && method !== 'HEAD') {
    const body = (await res.json().catch(() => undefined)) as unknown;
    if (Array.isArray(body)) parts.push('[]');
    else if (body && typeof body === 'object') {
      const error = (body as { error?: unknown }).error;
      if (typeof error === 'string') parts.push(`error=${error}`);
      parts.push(`{${Object.keys(body).sort().join(',')}}`);
    }
  } else {
    await res.body?.cancel();
  }
  const cache = res.headers.get('cache-control');
  if (cache) parts.push(`cache=${cache}`);
  const location = res.headers.get('location');
  if (location) parts.push(`location=${normalize(location)}`);
  if (res.headers.has('set-cookie')) parts.push('set-cookie');
  return `${parts.join(' ')} | by ${handler}`;
}

/** The row's pattern with the seed's ids where it names one. */
function addressFor(pattern: string, seed: Seed): string {
  const real: Record<string, string> = {
    ':ws': seed.ws,
    ...(seed.taskId ? { ':taskId': seed.taskId } : {}),
    ...(seed.docId ? { ':docId': encodeURIComponent(seed.docId) } : {}),
    ...(seed.setId ? { ':setId': encodeURIComponent(seed.setId) } : {}),
    ...(seed.goalId ? { ':goalId': encodeURIComponent(seed.goalId) } : {}),
    ...(seed.itemId ? { ':itemId': encodeURIComponent(seed.itemId) } : {}),
  };
  return exampleFor(pattern)
    .split('/')
    .map((seg, i) => real[pattern.split('/')[i] ?? ''] ?? seg)
    .join('/');
}

describe('every route-table row is answered as recorded', () => {
  let handle: ServerHandle;
  let dataDir: string;
  let base: string;
  let seeds = 0;
  let spy: RouteHandlerSpy;
  const answers = new Map<string, string>();

  const seed = async (pattern: string): Promise<Seed> => {
    seeds += 1;
    // Seeds are built in parallel, so `seeds` moves on during the awaits.
    const n = seeds;
    const ws = handle.tasks.createWorkspace(`Riverbend ${n}`).id;
    const actor = { id: 'agent-harborlight', name: 'Harborlight', kind: 'agent' } as const;
    const built: Seed = { ws };
    // Deleting a board is refused while it holds an open task, so the board's
    // own address gets one too.
    if (/:(taskId|itemId)|:ws$/.test(pattern)) {
      const filed = handle.tasks.createTask(ws, {
        title: 'Harborlight survey',
        assignee: 'human',
        actor,
      });
      if (!filed.ok) throw new Error('seed: task create refused');
      built.taskId = filed.task.id;
    }
    if (pattern.includes(':goalId')) {
      const added = handle.tasks.addGoal(ws, { title: 'Saltmarsh' }, { actor });
      if (!added.ok) throw new Error('seed: goal add refused');
      built.goalId = added.goal.id;
    }
    if (built.taskId && pattern.includes(':itemId')) {
      const review = { shape: 'review', headline: 'Is the Riverbend timetable right?' };
      const item = handle.tasks.addReviewItem(built.taskId, review, { actor });
      if (!item.ok) throw new Error('seed: review item refused');
      built.itemId = item.item.id;
    }
    if (pattern.includes(':docId')) {
      const file = join(dataDir, `saltmarsh-${n}.md`);
      writeFileSync(file, '# Saltmarsh\n\nBody.\n');
      const res = await fetch(`${base}/workspaces/${ws}/docs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ docId: `saltmarsh-${n}`, sourceUrl: file }),
      });
      if (res.status !== 200) throw new Error(`seed: doc create → ${res.status}`);
      built.docId = ((await res.json()) as { docId: string }).docId;
    }
    if (!pattern.includes(':setId')) return built;
    const folder = join(dataDir, `riverbend-${n}`);
    mkdirSync(folder);
    writeFileSync(join(folder, 'notes.md'), '# Riverbend\n');
    const set = await fetch(`${base}/workspaces/${ws}/attachments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repo: folder, reviewId: `riverbend-${n}` }),
    });
    if (set.status !== 200) throw new Error(`seed: attachment → ${set.status}`);
    const { reviewId } = (await set.json()) as { reviewId: string };
    return { ...built, setId: reviewId };
  };

  beforeAll(async () => {
    // The spy replaces the route modules, so the server is imported after it.
    spy = await spyOnRouteHandlers();
    const { createServer } = await import('../src/server.ts');
    // The seeds below create sixteen bound docs at once, and each create reads
    // its file through the pool under the scaled 300ms deadline. On a loaded CI
    // runner one healthy read outlasted it, was quarantined, and the create
    // answered 409 (run 46839746414). No row here is about slow files, so pool
    // calls get the production deadline, as in board-socket-lead-binds.test.ts.
    boundFiles.deadlineMs = DEFAULT_DOC_STORE_TIMINGS.boundReadDeadlineMs;
    dataDir = mkdtempSync(join(tmpdir(), 'route-answers-'));
    handle = createServer({
      port: 0,
      dataDir,
      identifyAgentCaller: async () => ({ ok: true, agentId: 'a-1', via: 'session' }),
      deployer: new Deployer({
        run: async () => ({
          ok: true,
          status: 'deployed',
          changed: false,
          before: 'aaaaaaa',
          after: 'aaaaaaa',
          behind: 0,
          ahead: 0,
          message: 'fixture deploy',
          ranAt: 1,
          restartRequested: false,
        }),
        now: () => 1,
      }),
      pluginRefresher: new PluginRefresher({
        run: async () => ({
          ok: true,
          before: '0.0.1',
          after: '0.0.1',
          changed: false,
          message: 'fixture refresh',
          ranAt: 1,
        }),
        minIntervalMs: 0,
      }),
    });
    base = `http://127.0.0.1:${handle.port}`;

    // The shared read seed carries every optional fixture.
    const shared = await seed(':taskId :docId :setId :goalId :itemId');
    // Every row's own methods, plus a HEAD beside every GET: Hono answers a
    // HEAD from a GET handler by itself, so a family that moves would start
    // answering HEAD where the chain did something else.
    const rows = ROUTE_TABLE.flatMap((e) => {
      const methods =
        e.methods.includes('GET') && !e.methods.includes('HEAD')
          ? [...e.methods, 'HEAD']
          : e.methods;
      return methods.map((method) => ({ pattern: e.pattern, method }));
    });
    // And every method on the addresses around the row-dispatched board
    // families' rows that no row names (`route-off-row-probes.ts`).
    const isRow = (t: string) => ROUTE_TABLE.some((e) => e.pattern === t);
    for (const pattern of offRowTemplates(isRow)) {
      for (const method of OFF_ROW_METHODS) rows.push({ pattern, method });
    }
    // Reads first, against one seed; then each write against a seed of its own.
    const ordered = [
      ...rows.filter((r) => READS.has(r.method)),
      ...rows.filter((r) => !READS.has(r.method)),
    ];
    // Every write's seed is built before any recorded request, in bounded
    // parallel batches: the spy only
    // attributes one request at a time, so the recorded requests themselves
    // stay sequential.
    const writes = ordered.filter((r) => !READS.has(r.method));
    const own: Seed[] = [];
    for (let i = 0; i < writes.length; i += SEED_BATCH) {
      const batch = writes.slice(i, i + SEED_BATCH);
      own.push(...(await Promise.all(batch.map((r) => seed(r.pattern)))));
    }
    let nextOwn = 0;
    for (const { pattern, method } of ordered) {
      const key = `${method} ${pattern}`;
      if (answers.has(key)) continue;
      const at = READS.has(method) ? shared : own[nextOwn++];
      if (!at) throw new Error(`no seed left for ${key}`);
      const hasBody = !READS.has(method);
      spy.begin();
      const query = READS.has(method) ? (READ_QUERY[pattern] ?? '') : '';
      const res = await fetch(`${base}${addressFor(pattern, at)}${query}`, {
        method,
        redirect: 'manual',
        headers: hasBody ? { 'content-type': 'application/json' } : {},
        ...(hasBody ? { body: '{}' } : {}),
      });
      const normalize = (text: string) =>
        text
          .replaceAll(base, '<base>')
          .replaceAll(at.ws, ':ws')
          .replaceAll(at.taskId ?? ':taskId', ':taskId')
          .replaceAll(at.setId ?? ':setId', ':setId')
          .replaceAll(at.goalId ?? ':goalId', ':goalId')
          .replaceAll(at.itemId ?? ':itemId', ':itemId')
          .replaceAll(encodeURIComponent(at.docId ?? ':docId'), ':docId')
          .replaceAll(at.docId ?? ':docId', ':docId');
      answers.set(key, await answerOf(res, method, normalize, spy.answeredBy()));
    }
    if (UPDATE) {
      const sorted = Object.fromEntries([...answers].sort(([a], [b]) => a.localeCompare(b)));
      writeFileSync(FIXTURE, `${JSON.stringify(sorted, null, 2)}\n`);
    }
    // About 2,000 requests and 1,200 seeds. On
    // a loaded CI shard it overran bun's 5s hook default (main at ebbc4422b).
    // The bound is a ceiling for a starved runner, not a measurement.
  }, 60_000);

  afterAll(async () => {
    spy.stop();
    await handle.stop();
    boundFiles.deadlineMs = DOC_STORE_TIMINGS.boundReadDeadlineMs;
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('records an answer for every (pattern, method) in the table, and no other', () => {
    const recorded = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Record<string, string>;
    expect(Object.keys(recorded).sort()).toEqual([...answers.keys()].sort());
  });

  it('answers each one exactly as recorded', () => {
    const recorded = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Record<string, string>;
    const changed = [...answers]
      .filter(([key, got]) => key in recorded && recorded[key] !== got)
      .map(([key, got]) => `${key}: recorded "${recorded[key]}", now "${got}"`);
    expect(changed).toEqual([]);
  });

  it('reaches handlers past the workspace scope (positive control)', () => {
    // If the seed stopped working, every board row would read the scope's 404
    // and the snapshot would hold nothing about the handlers behind it.
    expect(answers.get('GET /workspaces/:ws/tasks/:taskId/detail')).toStartWith('200 ');
    expect(answers.get('GET /workspaces/:ws/docs/:docId/content')).toStartWith('200 ');
    expect(answers.get('GET /workspaces/:ws/attachments/:setId/files')).toStartWith('200 ');
  });

  it('names the module behind each answer (positive control for the spy)', () => {
    // If the spy stopped seeing the route modules, every row would read
    // `by chain` and the handler column would hold nothing.
    expect(answers.get('GET /workspaces/:ws/tasks/:taskId/detail')).toContain('| by tasks.ts:');
    expect(answers.get('POST /recall/status')).toContain('| by recall-webhook.ts:');
    const handlers = new Set([...answers.values()].map((a) => a.split(' | by ')[1]));
    expect(handlers.size).toBeGreaterThan(40);
  });
});
