/**
 * The one server, three members and case lists behind the role-rules files:
 *
 *  - `role-rules-refused.test.ts`: each role below a share-visible row's rule
 *  - `role-rules-allowed.test.ts`: each role that meets it
 *  - `role-rules-hidden.test.ts`: all three roles on every other row
 *  - `role-rules-enforced.test.ts`: the levels, the Yjs frames, report-only,
 *    and the check that the three lists above miss no row, method or role
 *
 * Each file boots its own server, so they run beside each other. A member's
 * token is signed once per file: the same member asks every time.
 *
 * Every name here is invented.
 */
import { expect } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SHARE_VISIBLE_GATES } from '../src/middleware/host-guard.ts';
import { type RoleNeed, roleMeets, roleNeedFor } from '../src/route-role-rules.ts';
import { ROUTE_TABLE } from '../src/route-table-rows.ts';
import type { RouteEntry } from '../src/route-table.ts';
import { createServer } from '../src/server.ts';
import { accessHarness } from './access-share.ts';

const SHARE_AUD = 'aud-role-rules-enforced';
export const SHARE_HOST = 'share.example.test';
export const CF_RAY = { 'cf-ray': '8a1b2c3d4e5f-SJC' };

export const MEMBERS = {
  view: 'alice@harborlight.example',
  comment: 'bob@harborlight.example',
  edit: 'riverbend@harborlight.example',
} as const;
export type Role = keyof typeof MEMBERS;
export const ROLES: readonly Role[] = ['view', 'comment', 'edit'];

/** The answers a role refusal gives, and the scope refusal a guard gives. */
export const ROLE_REFUSALS = new Set(['view_only', 'comment_only', 'owner_only', 'no_role_rule']);

/** Gates answered above the host guard or on another host: no member path. */
const NOT_A_MEMBER_PATH = new Set([
  'open',
  'home-feed',
  'github-push',
  'board-import',
  'recall-callback',
]);

export interface Seed {
  ws: string;
  docId: string;
  taskId: string;
  goalId: string;
  itemId: string;
  threadId: string;
}

/** The row's pattern with real ids where it names one. */
export const pathOf = (row: RouteEntry, s: Seed): string =>
  row.pattern
    .split('/')
    .map((seg) => {
      if (seg === '*') return 'asset.js';
      if (!seg.startsWith(':')) return seg;
      const name = seg.slice(1);
      if (name === 'setId') return s.ws;
      const value = (s as unknown as Record<string, string>)[name];
      return value ?? row.example.split('/')[row.pattern.split('/').indexOf(seg)] ?? 'x-1';
    })
    .join('/');

const shareRows = (): Array<{ row: RouteEntry; method: string; need: RoleNeed }> =>
  ROUTE_TABLE.filter((r) => SHARE_VISIBLE_GATES.has(r.gate)).flatMap((row) =>
    row.methods.map((method) => {
      const need = roleNeedFor(row.example, method);
      if (need === 'deny') throw new Error(`no rule: ${method} ${row.pattern}`);
      return { row, method, need };
    }),
  );

/** One request the suite makes: a role, on a row, by one of its methods. */
export interface RouteCase {
  row: RouteEntry;
  method: string;
  role: Role;
}

/** Share-visible rows whose rule is above the role. */
export const refusedCases = (): RouteCase[] =>
  shareRows().flatMap(({ row, method, need }) =>
    ROLES.filter((role) => !roleMeets(role, need)).map((role) => ({ row, method, role })),
  );

/** Share-visible rows whose rule the role meets, one role after another. */
export const allowedCases = (): RouteCase[] =>
  ROLES.flatMap((role) =>
    shareRows()
      .filter(({ need }) => roleMeets(role, need))
      .map(({ row, method }) => ({ row, method, role })),
  );

/**
 * Why a row that is not share-visible is not sent: no member can ask for it,
 * or a share-visible row matching the same address and method speaks for it,
 * and the two lists above hold that row to its rule. `null` means it is sent.
 */
export const notSentBecause = (row: RouteEntry, method: string, s: Seed): string | null => {
  if (NOT_A_MEMBER_PATH.has(row.gate)) return `gate ${row.gate}`;
  if (row.pattern === '*') return 'the catch-all';
  if (roleNeedFor(pathOf(row, s), method) !== 'deny') return 'a share-visible row answers it';
  return null;
};

/** Every other row a member could ask for, as all three roles. */
export const hiddenCases = (s: Seed): RouteCase[] =>
  ROUTE_TABLE.filter((row) => !SHARE_VISIBLE_GATES.has(row.gate)).flatMap((row) =>
    row.methods
      .filter((method) => notSentBecause(row, method, s) === null)
      .flatMap((method) => ROLES.map((role) => ({ row, method, role }))),
  );

/** Requests in flight at once, where none of them can change another's answer. */
const AT_ONCE = 24;

/**
 * Run `send` over every case, a batch at a time. One after another, each
 * request waits for its own turn on a loaded machine; a batch shares one.
 */
export async function inBatches<T>(cases: T[], send: (c: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < cases.length; i += AT_ONCE) {
    await Promise.all(cases.slice(i, i + AT_ONCE).map(send));
  }
}

/** A server with one seeded board and a member at each of the three levels. */
export async function roleRulesServer() {
  const access = await accessHarness(MEMBERS.view);
  const tokens = new Map<string, Promise<string>>();
  /** The member's one Access token, signed the first time it is asked for. */
  const tokenFor = (email: string): Promise<string> => {
    const held = tokens.get(email);
    if (held) return held;
    const signed = access.signJwt(SHARE_AUD, email);
    tokens.set(email, signed);
    return signed;
  };
  const dataDir = mkdtempSync(join(tmpdir(), 'role-rules-'));
  const handle = createServer({
    port: 0,
    dataDir,
    ...access.serverOptions,
    shareLinkHosts: [SHARE_HOST],
    shareLinkAudience: SHARE_AUD,
  });
  const base = `http://127.0.0.1:${handle.port}`;
  let seeds = 0;

  const req = (path: string, host: string, init: RequestInit = {}) =>
    fetch(`${base}${path}`, {
      redirect: 'manual',
      ...init,
      headers: { host, ...((init.headers as Record<string, string>) ?? {}) },
    });
  const postLocal = (path: string, body: unknown) =>
    req(path, `localhost:${handle.port}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  /** One request as `role`; the status and the JSON error, body cancelled. */
  const asMember = async (
    role: Role,
    method: string,
    path: string,
  ): Promise<{ status: number; error: string | null; gate: string | null }> => {
    const abort = new AbortController();
    const writes = method !== 'GET' && method !== 'HEAD';
    const res = await req(path, SHARE_HOST, {
      method,
      signal: abort.signal,
      headers: {
        ...CF_RAY,
        'cf-access-jwt-assertion': await tokenFor(MEMBERS[role]),
        origin: `http://${SHARE_HOST}`,
        'sec-fetch-site': 'same-origin',
        ...(writes ? { 'content-type': 'application/json' } : {}),
      },
      ...(writes ? { body: '{}' } : {}),
    });
    let error: string | null = null;
    let gate: string | null = null;
    const type = res.headers.get('content-type') ?? '';
    if (type.startsWith('application/json') && method !== 'HEAD') {
      const body = (await res.json().catch(() => null)) as {
        error?: unknown;
        gate?: unknown;
      } | null;
      error = typeof body?.error === 'string' ? body.error : null;
      gate = typeof body?.gate === 'string' ? body.gate : null;
    } else {
      // A stream answers 200 and never ends: stop reading at the headers.
      abort.abort();
    }
    return { status: res.status, error, gate };
  };

  /** A board with a doc filed on it, a task, a goal, a review item and a thread;
   *  given a seed, the same board and doc with a new task, goal and item. */
  const seed = async (on?: Seed): Promise<Seed> => {
    seeds += 1;
    const n = seeds;
    const actor = { id: 'agent-harborlight', name: 'Harborlight', kind: 'agent' } as const;
    const ws = on?.ws ?? handle.tasks.createWorkspace('Riverbend').id;
    const task = handle.tasks.createTask(ws, {
      title: 'Saltmarsh survey',
      assignee: 'human',
      actor,
    });
    if (!task.ok) throw new Error('seed: task');
    const goal = handle.tasks.addGoal(ws, { title: `Saltmarsh ${n}` }, { actor });
    if (!goal.ok) throw new Error('seed: goal');
    const item = handle.tasks.addReviewItem(
      task.task.id,
      { shape: 'review', headline: 'Is the Riverbend timetable right?' },
      { actor },
    );
    if (!item.ok) throw new Error('seed: review item');
    if (on) return { ...on, taskId: task.task.id, goalId: goal.goal.id, itemId: item.item.id };
    const file = join(dataDir, 'harborlight-notes.md');
    writeFileSync(file, '# Harborlight notes\n\nBody.\n');
    const doc = await postLocal(`/workspaces/${ws}/docs`, {
      docId: 'harborlight-notes',
      type: 'markdown',
      sourceUrl: file,
    });
    if (doc.status !== 200) throw new Error(`seed: doc ${doc.status}`);
    const docId = ((await doc.json()) as { docId: string }).docId;
    const attached = await postLocal(`/workspaces/${ws}/docs:attach`, { docId });
    if (attached.status !== 200) throw new Error(`seed: attach ${attached.status}`);
    const thread = await postLocal(`/workspaces/${ws}/docs/${docId}/threads`, {
      author: { id: 'agent-harborlight', name: 'Harborlight', kind: 'agent' },
      text: 'A thread to act on.',
      anchor: {
        kind: 'element',
        fingerprint: { tag: 'P', text: 'Body.' },
        snippet: { text: 'Body.' },
      },
    });
    if (thread.status !== 200) throw new Error(`seed: thread ${thread.status}`);
    const threadId = ((await thread.json()) as { thread: { id: string } }).thread.id;
    return {
      ws,
      docId,
      taskId: task.task.id,
      goalId: goal.goal.id,
      itemId: item.item.id,
      threadId,
    };
  };

  const board = await seed();
  const join_ = async (email: string, level: 'view' | 'comment' | undefined) => {
    const r = await postLocal('/api/share/workspace', { workspaceId: board.ws });
    expect(r.status, await r.clone().text()).toBe(200);
    const { link } = (await r.json()) as { link: { linkId: string } };
    const redeemed = await req(`/s/${link.linkId}`, SHARE_HOST, {
      headers: { ...CF_RAY, 'cf-access-jwt-assertion': await tokenFor(email) },
    });
    expect(redeemed.status).toBe(302);
    if (level) expect(handle.shareLinks.setMemberRole(board.ws, email, 'member', level)).toBe(true);
  };

  handle.shareLinks.addToAudience(board.ws, ['@harborlight.example'], 'Saltmarsh');
  await join_(MEMBERS.view, 'view');
  await join_(MEMBERS.comment, 'comment');
  // No level set: a member as every member was before levels existed.
  await join_(MEMBERS.edit, undefined);

  return {
    handle,
    shared: board,
    /** The shared board with a task, goal and review item of the caller's own. */
    freshSeed: () => seed(board),
    asMember,
    tokenFor,
    stop: async () => {
      await handle.stop();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

export type RoleRulesServer = Awaited<ReturnType<typeof roleRulesServer>>;
