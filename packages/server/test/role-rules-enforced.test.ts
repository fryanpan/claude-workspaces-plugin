/**
 * Every route a board member can reach, called as an editor, a commenter and
 * a read-only member, answers as its role rule says.
 *
 * For each share-visible row of the route table and each method it answers,
 * the request is sent through the real share hostname, signed in as each of
 * the three members. A role below the row's rule (`route-role-rules.ts`) must
 * get the level's 403; a role that meets it must not. Every other row must be
 * refused to all three by the host guard. The Yjs socket's frame kinds are
 * sent as each role too (`socket-role-rules.ts`).
 *
 * Every name here is invented.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as encoding from 'lib0/encoding';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import { SHARE_VISIBLE_GATES } from '../src/middleware/host-guard.ts';
import { type RoleNeed, roleMeets, roleNeedFor } from '../src/route-role-rules.ts';
import { ROUTE_TABLE } from '../src/route-table-rows.ts';
import type { RouteEntry } from '../src/route-table.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { YJS_FRAME_RULES } from '../src/socket-role-rules.ts';
import { accessHarness } from './access-share.ts';
import { waitFor } from './wait-for.ts';

const SHARE_AUD = 'aud-role-rules-enforced';
const SHARE_HOST = 'share.example.test';
const CF_RAY = { 'cf-ray': '8a1b2c3d4e5f-SJC' };

const MEMBERS = {
  view: 'alice@harborlight.example',
  comment: 'bob@harborlight.example',
  edit: 'riverbend@harborlight.example',
} as const;
type Role = keyof typeof MEMBERS;
const ROLES: readonly Role[] = ['view', 'comment', 'edit'];

/** The answers a role refusal gives, and the scope refusal a guard gives. */
const ROLE_REFUSALS = new Set(['view_only', 'comment_only', 'owner_only', 'no_role_rule']);

/** Gates answered above the host guard or on another host: no member path. */
const NOT_A_MEMBER_PATH = new Set([
  'open',
  'home-feed',
  'github-push',
  'board-import',
  'recall-callback',
]);

interface Seed {
  ws: string;
  docId: string;
  taskId: string;
  goalId: string;
  itemId: string;
  threadId: string;
}

describe('every route answers each role as its rule says', () => {
  let handle: ServerHandle;
  let dataDir: string;
  let base: string;
  let signJwt: (aud: string, email?: string) => Promise<string>;
  let shared: Seed;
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
        'cf-access-jwt-assertion': await signJwt(SHARE_AUD, MEMBERS[role]),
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

  /** A board with a doc filed on it, a task, a goal, a review item and a thread. */
  const seed = async (): Promise<Seed> => {
    seeds += 1;
    const n = seeds;
    const actor = { id: 'agent-harborlight', name: 'Harborlight', kind: 'agent' } as const;
    const ws = shared?.ws ?? handle.tasks.createWorkspace('Riverbend').id;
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
    if (shared)
      return { ...shared, taskId: task.task.id, goalId: goal.goal.id, itemId: item.item.id };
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

  /** The row's pattern with real ids where it names one. */
  const pathOf = (row: RouteEntry, s: Seed): string =>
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

  const join_ = async (email: string, access: 'view' | 'comment' | undefined) => {
    const r = await postLocal('/api/share/workspace', { workspaceId: shared.ws });
    expect(r.status, await r.clone().text()).toBe(200);
    const { link } = (await r.json()) as { link: { linkId: string } };
    const redeemed = await req(`/s/${link.linkId}`, SHARE_HOST, {
      headers: { ...CF_RAY, 'cf-access-jwt-assertion': await signJwt(SHARE_AUD, email) },
    });
    expect(redeemed.status).toBe(302);
    if (access)
      expect(handle.shareLinks.setMemberRole(shared.ws, email, 'member', access)).toBe(true);
  };

  const shareRows = (): Array<{ row: RouteEntry; method: string; need: RoleNeed }> =>
    ROUTE_TABLE.filter((r) => SHARE_VISIBLE_GATES.has(r.gate)).flatMap((row) =>
      row.methods.map((method) => {
        const need = roleNeedFor(row.example, method);
        if (need === 'deny') throw new Error(`no rule: ${method} ${row.pattern}`);
        return { row, method, need };
      }),
    );

  beforeAll(async () => {
    const access = await accessHarness(MEMBERS.view);
    signJwt = access.signJwt;
    dataDir = mkdtempSync(join(tmpdir(), 'role-rules-enforced-'));
    handle = createServer({
      port: 0,
      dataDir,
      ...access.serverOptions,
      shareLinkHosts: [SHARE_HOST],
      shareLinkAudience: SHARE_AUD,
    });
    base = `http://127.0.0.1:${handle.port}`;
    shared = await seed();
    handle.shareLinks.addToAudience(shared.ws, ['@harborlight.example'], 'Saltmarsh');
    await join_(MEMBERS.view, 'view');
    await join_(MEMBERS.comment, 'comment');
    // No level set: a member as every member was before levels existed.
    await join_(MEMBERS.edit, undefined);
  });

  afterAll(async () => {
    await handle.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('reads a member who never had a level as an editor', () => {
    expect(handle.shareLinks.accessRoleOf(shared.ws, MEMBERS.edit)).toBe('edit');
    expect(handle.shareLinks.accessRoleOf(shared.ws, MEMBERS.comment)).toBe('comment');
    expect(handle.shareLinks.accessRoleOf(shared.ws, MEMBERS.view)).toBe('view');
  });

  it('refuses each role every share-visible route its rule puts above it', async () => {
    const wrong: string[] = [];
    let refused = 0;
    for (const { row, method, need } of shareRows()) {
      for (const role of ROLES) {
        if (roleMeets(role, need)) continue;
        const got = await asMember(role, method, pathOf(row, shared));
        refused += 1;
        // Refused by the admission gate itself, not by a handler that
        // happens to check for itself: only admission stamps `gate`.
        if (
          got.status !== 403 ||
          !ROLE_REFUSALS.has(got.error ?? '') ||
          got.gate !== 'role-rules'
        ) {
          wrong.push(`${role} ${method} ${row.pattern} → ${got.status} ${got.error}`);
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(refused).toBeGreaterThan(100);
  }, 120_000);

  it('lets each role through every share-visible route its rule allows', async () => {
    const wrong: string[] = [];
    let allowed = 0;
    // Reads and the commenter's writes on the shared seed; each editor write
    // on a task, goal and item of its own, so an archive cannot move a later
    // answer.
    for (const role of ROLES) {
      for (const { row, method, need } of shareRows()) {
        if (!roleMeets(role, need)) continue;
        const writes = method !== 'GET' && method !== 'HEAD';
        const at = writes && role === 'edit' ? await seed() : shared;
        const got = await asMember(role, method, pathOf(row, at));
        allowed += 1;
        // Not refused, and not a crash either: a 500 would pass a refusal
        // check while proving nothing about the route.
        if (
          ROLE_REFUSALS.has(got.error ?? '') ||
          got.error === 'out_of_share_scope' ||
          got.status >= 500
        ) {
          wrong.push(`${role} ${method} ${row.pattern} → ${got.status} ${got.error}`);
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(allowed).toBeGreaterThan(200);
  }, 120_000);

  it('refuses all three every route that is not share-visible', async () => {
    const wrong: string[] = [];
    let checked = 0;
    for (const row of ROUTE_TABLE) {
      if (SHARE_VISIBLE_GATES.has(row.gate) || NOT_A_MEMBER_PATH.has(row.gate)) continue;
      if (row.pattern === '*') continue;
      for (const method of row.methods) {
        const path = pathOf(row, shared);
        // A share-visible row matching the same address and method speaks
        // for it; the tests above hold that row to its rule.
        if (roleNeedFor(path, method) !== 'deny') continue;
        for (const role of ROLES) {
          const got = await asMember(role, method, path);
          checked += 1;
          if (got.status < 400) wrong.push(`${role} ${method} ${row.pattern} → ${got.status}`);
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(checked).toBeGreaterThan(300);
  }, 120_000);

  it('sends every Yjs frame kind as each role, and keeps only what the role may send', async () => {
    const kindOf = (f: Uint8Array) => f[0];
    const live = () => {
      const doc = handle.docStore.get(shared.docId);
      if (!doc) throw new Error('no live doc');
      return doc.ydoc;
    };
    const frame = (kind: number, write: (enc: encoding.Encoder) => void) => {
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, kind);
      write(enc);
      return encoding.toUint8Array(enc);
    };
    /** A doc edit: the root `key` set to `role`, in a text and in component state. */
    const edit = (key: string, role: string, step: 'step2' | 'update') => {
      const d = new Y.Doc();
      Y.applyUpdate(d, Y.encodeStateAsUpdate(live()));
      const before = Y.encodeStateVector(d);
      d.transact(() => {
        d.getText(key).insert(0, role);
        d.getMap('components').set(`${key}-${role}`, { zoom: 3 });
      });
      const update = Y.encodeStateAsUpdate(d, before);
      return frame(0, (enc) =>
        step === 'step2'
          ? syncProtocol.writeSyncStep2(enc, d, before)
          : syncProtocol.writeUpdate(enc, update),
      );
    };
    const sent: Record<string, (role: Role) => Uint8Array> = {
      'sync-step1': () => frame(0, (enc) => syncProtocol.writeSyncStep1(enc, new Y.Doc())),
      'sync-step2': (role) => edit('frames-step2', role, 'step2'),
      'sync-update': (role) => edit('frames-update', role, 'update'),
      awareness: () => {
        const a = new awarenessProtocol.Awareness(new Y.Doc());
        a.setLocalState({ cursor: null });
        return frame(1, (enc) =>
          encoding.writeVarUint8Array(
            enc,
            awarenessProtocol.encodeAwarenessUpdate(a, [a.clientID]),
          ),
        );
      },
      probe: () => frame(3, () => {}),
      reset: () => frame(2, () => {}),
      access: () => frame(4, (enc) => encoding.writeVarString(enc, '{"role":"owner"}')),
    };
    expect(Object.keys(sent).sort()).toEqual(Object.keys(YJS_FRAME_RULES).sort());

    for (const role of ROLES) {
      const ws = new WebSocket(
        `ws://127.0.0.1:${handle.port}/workspaces/${shared.ws}/docs/${shared.docId}/y`,
        {
          headers: {
            host: SHARE_HOST,
            ...CF_RAY,
            'cf-access-jwt-assertion': await signJwt(SHARE_AUD, MEMBERS[role]),
          },
        } as unknown as string[],
      );
      ws.binaryType = 'arraybuffer';
      const frames: Uint8Array[] = [];
      ws.addEventListener('message', (e) => frames.push(new Uint8Array(e.data as ArrayBuffer)));
      const opened = await new Promise<boolean>((resolve) => {
        ws.addEventListener('open', () => resolve(true));
        ws.addEventListener('error', () => resolve(false));
      });
      expect(opened, role).toBe(true);
      for (const [name, build] of Object.entries(sent)) {
        const probes = frames.filter((f) => kindOf(f) === 3).length;
        ws.send(build(role));
        ws.send(sent.probe?.(role) as Uint8Array);
        // The probe's echo means the frame before it was handled.
        await waitFor(
          () => frames.filter((f) => kindOf(f) === 3).length > probes + (name === 'probe' ? 1 : 0),
          {
            describe: `${role} ${name}: the probe echo`,
          },
        );
      }
      const mayWrite = roleMeets(role, YJS_FRAME_RULES['sync-update'] ?? 'owner');
      for (const key of ['frames-step2', 'frames-update']) {
        expect(live().getText(key).toString().includes(role), `${role} ${key}`).toBe(mayWrite);
        expect(live().getMap('components').has(`${key}-${role}`), `${role} ${key}`).toBe(mayWrite);
      }
      // Step 1 is a read every role may make: it is answered with a step 2.
      expect(
        frames.some((f) => kindOf(f) === 0),
        role,
      ).toBe(true);
      ws.close();
    }
  });

  it('report-only: a narrow role’s refusal is logged, not enforced', async () => {
    handle.shareLinks.setRolesMode(shared.ws, 'report-only');
    try {
      const got = await asMember('view', 'POST', `/workspaces/${shared.ws}/goals/add`);
      expect(got.error).not.toBe('view_only');
      // An owner-only route still refuses.
      const owner = await asMember('edit', 'PUT', `/workspaces/${shared.ws}/settings`);
      expect(owner.status).toBe(403);
    } finally {
      handle.shareLinks.setRolesMode(shared.ws, 'enforce');
    }
  });
});
