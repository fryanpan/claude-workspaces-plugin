/**
 * A connected agent never has more than its member (bring your own agent).
 *
 * A. A view-only member's agent, and a comment member's: every write route the
 *    server answers below admission is refused with the member's level named
 *    (for the comment member's, every one the role rules put above comment),
 *    one test per route and method, read off the route table so a new write
 *    route is covered the day it is added. A websocket upgrade is refused
 *    too. The same agent still reads the board.
 * B. The view-only member's agent over its MCP connector: the session opens
 *    and reads the task list, and each write tool comes back refused with the
 *    sentence, changing nothing.
 * C. An edit member's agent writes, but cannot answer a review item or a
 *    decision, share the board, or change anybody's access.
 *
 * Real server, port 0, a temp data dir, invented names.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { roleMeets, roleNeedFor } from '../src/route-role-rules.ts';
import { ROUTE_TABLE } from '../src/route-table-rows.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { signedInPerson } from './signed-in-person.ts';
import { seedBoard } from './workspace-seed.ts';

const json = { 'content-type': 'application/json' };
const OPERATOR = {
  id: 'known-operator',
  name: 'Harborlight Owner',
  kind: 'known',
  color: '#2e7dd7',
};
const DECISION = {
  shape: 'decision',
  headline: 'Which tide table the chart reads',
  detail: 'The harbour table is hourly. The coast table is every ten minutes.',
  options: [
    { id: 'o-1', label: 'Harbour table' },
    { id: 'o-2', label: 'Coast table' },
  ],
};
/** Gates answered below admission, where an agent's key is judged. */
const BELOW_ADMISSION = new Set([
  'share-scope',
  'owner-in-handler',
  'trusted-local',
  'loopback-only',
]);
/** Families the open app answers above admission, each behind its own gate. */
const ABOVE_ADMISSION = new Set([
  'routes/github-hub.ts',
  'routes/home-feed.ts',
  'routes/home-answer.ts',
  'routes/board-import.ts',
  'routes/agent-connect-redeem.ts',
]);
/** The agent's own writes, which touch no board content (`agent-grant-limits.ts`). */
const OWN =
  /^(?:\/api\/board-tokens\/refresh|\/mcp|\/workspaces\/:ws\/mcp|\/api\/agents\/:agentId\/(?:watches|person|messages\/:\w+))$/;

let handle: ServerHandle;
let dataDir = '';
let base = '';
let ws = '';
let other = '';
let task = '';
let item = '';
const keys: Record<'view' | 'comment' | 'edit', string> = { view: '', comment: '', edit: '' };
const agentOf: Record<'view' | 'comment' | 'edit', string> = { view: '', comment: '', edit: '' };

const asAgent = (token: string, path: string, init: RequestInit = {}) =>
  fetch(`${base}${path}`, {
    ...init,
    headers: { ...json, authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
  });

async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: json,
    body: JSON.stringify(body),
  });
  expect(res.status, `${path}: ${await res.clone().text()}`).toBe(200);
  return (await res.json()) as T;
}

/** A member at `access`, connected: their agent's key. */
async function connected(email: string, name: string, access: 'view' | 'comment' | 'edit') {
  const link = handle.shareLinks.create({ workspaceId: ws, createdBy: 'known-owner' });
  handle.shareLinks.addToAudience(ws, [email], 'Saltmarsh');
  expect(handle.shareLinks.redeem(link.linkId, email)).toMatchObject({ ok: true });
  if (access !== 'edit')
    expect(handle.shareLinks.setMemberRole(ws, email, 'member', access)).toBe(true);
  const person = signedInPerson(handle, dataDir, base, { email, name });
  const made = await fetch(`${base}/workspaces/${ws}/me/agent-connect`, {
    method: 'POST',
    headers: { ...json, ...person.headers },
  });
  expect(made.status).toBe(201);
  const res = await fetch(((await made.json()) as { url: string }).url, { method: 'POST' });
  expect(res.status).toBe(201);
  const out = (await res.json()) as { token: string; mcp: { headers: Record<string, string> } };
  return { token: out.token, agentId: out.mcp.headers['X-CW-Agent'] ?? '' };
}

/** The route table's example path, on the real board. */
function concrete(example: string): string {
  return example.replace('/workspaces/w-shared', `/workspaces/${ws}`);
}

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'cw-agent-connect-writes-'));
  handle = createServer({ port: 0, dataDir } as Parameters<typeof createServer>[0]);
  base = `http://127.0.0.1:${handle.port}`;
  ws = await seedBoard(base, { name: 'Harborlight' });
  other = await seedBoard(base, { name: 'Riverbend' });
  task = (
    await post<{ task: { id: string } }>(`/workspaces/${ws}/tasks`, {
      author: OPERATOR,
      title: 'Reader can read the tide chart',
    })
  ).task.id;
  item = (
    await post<{ item: { id: string } }>(`/workspaces/${ws}/tasks/${task}/review-items`, {
      review: DECISION,
      author: OPERATOR,
    })
  ).item.id;
  for (const [access, email, name] of [
    ['view', 'riverbend.reader@harborlight.example', 'Riverbend'],
    ['comment', 'saltmarsh.commenter@harborlight.example', 'Saltmarsh'],
    ['edit', 'alice@harborlight.example', 'Alice'],
  ] as const) {
    const c = await connected(email, name, access);
    keys[access] = c.token;
    agentOf[access] = c.agentId;
  }
});

afterAll(async () => {
  await handle.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('A. a view or comment member’s agent makes no write', () => {
  const writes = ROUTE_TABLE.flatMap((row) =>
    BELOW_ADMISSION.has(row.gate) && !ABOVE_ADMISSION.has(row.module) && !OWN.test(row.pattern)
      ? row.methods.filter((m) => m !== 'GET' && m !== 'HEAD').map((m) => ({ row, method: m }))
      : [],
  );

  it('covers every write route the table names', () => {
    expect(writes.length).toBeGreaterThan(250);
  });

  /** A write the role rules allow a commenter: a comment, a reply, a resolve. */
  const commenterMay = (example: string, method: string) =>
    roleMeets('comment', roleNeedFor(example, method));

  it('a comment member’s agent comments, as its member may', async () => {
    const res = await asAgent(keys.comment, `/workspaces/${ws}/docs/task:${task}/threads`, {
      method: 'POST',
      body: JSON.stringify({ text: 'The harbour table reads hourly.', anchor: { kind: 'doc' } }),
    });
    const body = (await res.json()) as { error?: string };
    expect(['view_only', 'comment_only', 'people_only']).not.toContain(body.error ?? '');
    expect(res.status, JSON.stringify(body)).toBeLessThan(300);
  });

  for (const access of ['view', 'comment'] as const) {
    for (const { row, method } of writes) {
      if (access === 'comment' && commenterMay(row.example, method)) continue;
      it(`${access}: ${method} ${row.pattern} is refused`, async () => {
        const res = await asAgent(keys[access], concrete(row.example), {
          method,
          body: method === 'DELETE' ? undefined : '{}',
        });
        expect(res.status).toBe(403);
        const body = (await res.json()) as { error?: string; message?: string };
        expect(['view_only', 'comment_only', 'people_only']).toContain(body.error ?? '');
        expect(body.message ?? '').toMatch(/owner|person/);
      });
    }
  }

  it('a websocket upgrade is refused, and reads still answer', async () => {
    const upgrade = await asAgent(keys.view, `/workspaces/${ws}/events:stream`, {
      headers: { upgrade: 'websocket', connection: 'Upgrade' },
    });
    expect(upgrade.status).toBe(403);
    expect((await asAgent(keys.view, `/workspaces/${ws}/tasks`)).status).toBe(200);
    expect((await asAgent(keys.comment, `/workspaces/${ws}/tasks/${task}/detail`)).status).toBe(
      200,
    );
  });
});

/** An MCP session at the board's own address, as `claude mcp add` opens one. */
async function mcpSession(token: string, agentId: string) {
  const headers = {
    ...json,
    accept: 'application/json, text/event-stream',
    authorization: `Bearer ${token}`,
    'x-cw-agent': agentId,
    'x-cw-cwd': '/',
  };
  const init = await fetch(`${base}/workspaces/${ws}/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 't', version: '0' },
      },
    }),
  });
  expect(init.status, await init.clone().text()).toBe(200);
  const sid = init.headers.get('mcp-session-id') ?? '';
  const { result } = (await init.json()) as { result: { instructions: string } };
  let id = 1;
  const call = async (name: string, args: Record<string, unknown>) => {
    id += 1;
    const res = await fetch(`${base}/workspaces/${ws}/mcp`, {
      method: 'POST',
      headers: { ...headers, 'mcp-session-id': sid },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });
    const body = (await res.json()) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
    };
    return {
      isError: body.result?.isError === true,
      text: (body.result?.content ?? []).map((c) => c.text ?? '').join('\n'),
    };
  };
  return Object.assign(call, { instructions: result.instructions });
}

describe('B. the view-only member’s agent over MCP', () => {
  const WRITE_TOOLS: Array<[string, () => Record<string, unknown>]> = [
    [
      'create_tasks',
      () => ({ workspaceId: ws, tasks: [{ title: 'Reader can read the moon chart', body: 'x' }] }),
    ],
    ['task_transition', () => ({ workspaceId: ws, taskId: task, to: 'in-progress' })],
    [
      'rewrite_task',
      () => ({ workspaceId: ws, taskId: task, title: 'Reader can read the wind chart' }),
    ],
    ['archive_task', () => ({ workspaceId: ws, taskId: task, reason: 'x' })],
    ['add_review_item', () => ({ workspaceId: ws, taskId: task, review: DECISION })],
    [
      'answer_review_item',
      () => ({ workspaceId: ws, taskId: task, reviewItemId: item, answer: 'o-1' }),
    ],
    ['create_thread', () => ({ workspaceId: ws, docId: `task:${task}`, text: 'A comment' })],
  ];

  it('is told its board’s id first, which every later session needs', async () => {
    const { instructions } = await mcpSession(keys.view, agentOf.view);
    expect(instructions.split('\n')[0]).toContain(`workspaceId "${ws}"`);
  });

  it('reads the task list', async () => {
    const call = await mcpSession(keys.view, agentOf.view);
    const read = await call('list_tasks', { workspaceId: ws, fields: ['id', 'title'] });
    expect(read.isError, read.text).toBe(false);
    expect(read.text).toContain(task);
  });

  for (const [tool, args] of WRITE_TOOLS) {
    it(`${tool} is refused and changes nothing`, async () => {
      const call = await mcpSession(keys.view, agentOf.view);
      const before = await (await fetch(`${base}/workspaces/${ws}/tasks`)).text();
      const out = await call(tool, args());
      expect(out.isError, out.text).toBe(true);
      expect(out.text).toMatch(/view|person|403/i);
      expect(await (await fetch(`${base}/workspaces/${ws}/tasks`)).text()).toBe(before);
    });
  }
});

describe('C. an edit member’s agent works the board, and does only what a member’s agent may', () => {
  it('files a task', async () => {
    const res = await asAgent(keys.edit, `/workspaces/${ws}/tasks`, {
      method: 'POST',
      body: JSON.stringify({ title: 'Reader can read the swell chart' }),
    });
    expect(res.status, await res.clone().text()).toBe(200);
  });

  it('answers no review item and no decision: those are a person’s', async () => {
    for (const path of [
      `/workspaces/${ws}/tasks/${task}/review-items/${item}/answer`,
      `/workspaces/${ws}/tasks/${task}/answer`,
    ]) {
      const res = await asAgent(keys.edit, path, {
        method: 'POST',
        body: JSON.stringify({ optionId: 'o-1' }),
      });
      expect(res.status, path).toBe(403);
      expect(await res.json()).toMatchObject({ error: 'people_only' });
    }
  });

  it('cannot share the board, change anybody’s access, or reach another board', async () => {
    const refusals = [
      ['POST', '/api/share', { workspaceId: ws }],
      [
        'POST',
        `/workspaces/${ws}/members/${encodeURIComponent('alice@harborlight.example')}/role`,
        { role: 'owner' },
      ],
      [
        'DELETE',
        `/workspaces/${ws}/members/${encodeURIComponent('riverbend.reader@harborlight.example')}`,
        null,
      ],
      ['POST', `/workspaces/${other}/tasks`, { title: 'Reader can read a Riverbend chart' }],
    ] as const;
    for (const [method, path, body] of refusals) {
      const res = await asAgent(keys.edit, path, {
        method,
        body: body ? JSON.stringify(body) : undefined,
      });
      expect(res.status, `${method} ${path}`).toBe(403);
    }
    const members = (await (await fetch(`${base}/workspaces/${ws}/members`)).json()) as {
      members: Array<{ email: string; role?: string }>;
    };
    expect(members.members.map((m) => m.email)).toContain('riverbend.reader@harborlight.example');
    expect(members.members.find((m) => m.email === 'alice@harborlight.example')?.role).not.toBe(
      'owner',
    );
  });
});
