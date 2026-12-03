/**
 * Every agent tool, called as an edit, a comment and a view member's agent.
 *
 * Each member connects an agent (bring your own agent, an `at3` connect
 * grant) and opens an MCP session at the board's own address. The test then
 * calls every tool the MCP lists, once per member, with arguments built from
 * the tool's own schema. A tool speaks to the server over REST, so every
 * request each call makes is recorded as it leaves, with the answer it got.
 *
 * The rule each answer is checked against is the role rule, read off the
 * route table (`route-role-rules.ts`), not the gate that enforces it:
 * - a read is never refused for the member's level;
 * - a write that the member's level does not meet is refused: with that
 *   level named (`view_only`, `comment_only`) where the board-agent door
 *   sees it, or by a gate that answers first; a write it meets is not
 *   refused for the level;
 * - an answer to a review item or a decision is a person's act, refused to
 *   every agent (`people_only`);
 * - the agent's own bookkeeping (its token, its watches, the MCP transport)
 *   passes at every level.
 *
 * So a tool that reached the server some way the gate does not see would
 * show up here as a write that landed for a reader's agent.
 *
 * Real server, port 0, a temp data dir, invented names. Requests to anywhere
 * but this server are refused before they leave.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TOOL_LIST } from '../../mcp/src/tool-schemas.ts';
import { isPersonOnly, roleMeets, roleNeedFor } from '../src/route-role-rules.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { signedInPerson } from './signed-in-person.ts';
import { seedBoard } from './workspace-seed.ts';

type Level = 'edit' | 'comment' | 'view';
const LEVELS: readonly Level[] = ['view', 'comment', 'edit'];
const ROLE_ERRORS = new Set(['view_only', 'comment_only', 'people_only']);
/** The agent's own writes, which touch no board content (`agent-grant-limits.ts`). */
const OWN_WRITE =
  /^(?:\/api\/board-tokens\/refresh|\/mcp|\/workspaces\/[^/]+\/mcp|\/api\/agents\/[^/]+\/(?:watches|person|messages\/[^/]+))$/;
const json = { 'content-type': 'application/json' };
const OPERATOR = {
  id: 'known-operator',
  name: 'Harborlight Owner',
  kind: 'known',
  color: '#2e7dd7',
};

interface Call {
  level: Level;
  tool: string;
  method: string;
  path: string;
  status: number;
  error: string | null;
}

let handle: ServerHandle;
let dataDir = '';
let base = '';
let ws = '';
let task = '';
let item = '';
let docId = '';
const realFetch = globalThis.fetch;
const calls: Call[] = [];
/** Whose call is in flight: the token its requests carry names the member. */
const tokens: Record<Level, string> = { view: '', comment: '', edit: '' };
let current: { level: Level; tool: string } | null = null;

/** The values a tool's argument gets, by name, on this board. */
function valueFor(name: string, schema: { type?: string; items?: unknown }): unknown {
  const known: Record<string, unknown> = {
    workspaceId: ws,
    taskId: task,
    taskIds: [task],
    docId,
    reviewItemId: item,
    itemId: item,
    threadId: 'th-none',
    commentId: 'c-none',
    text: 'Riverbend note',
    title: 'Agent can read the Saltmarsh tide chart',
    body: 'Riverbend body',
    reason: 'Harborlight check',
    path: join(dataDir, 'none.md'),
  };
  if (name in known) return known[name];
  switch (schema.type) {
    case 'string':
      return 'x';
    case 'number':
    case 'integer':
      return 1;
    case 'boolean':
      return false;
    case 'array':
      return [];
    default:
      return {};
  }
}

function argsFor(tool: (typeof TOOL_LIST.tools)[number]): Record<string, unknown> {
  const schema = tool.inputSchema as {
    properties?: Record<string, { type?: string }>;
    required?: string[];
  };
  const out: Record<string, unknown> = {};
  for (const name of schema.required ?? []) {
    out[name] = valueFor(name, schema.properties?.[name] ?? {});
  }
  return out;
}

/**
 * The answer the role rule gives this request from this member's agent: the
 * refusal code the board-agent door gives it, or `pass` when the member's
 * level lets the request through to the route.
 */
type Verdict = 'pass' | 'people_only' | 'view_only' | 'comment_only';
function ruleFor(level: Level, method: string, path: string): Verdict {
  if (method === 'GET' || method === 'HEAD') return 'pass';
  if (OWN_WRITE.test(path)) return 'pass';
  if (isPersonOnly(path)) return 'people_only';
  if (level === 'edit') return 'pass';
  if (level === 'comment' && roleMeets('comment', roleNeedFor(path, method))) return 'pass';
  return level === 'comment' ? 'comment_only' : 'view_only';
}

/**
 * What is wrong with this answer, or null. A request the rule refuses must be
 * refused (403): with the rule's own code where the door saw it, or by a gate
 * that answers before the door. A request the rule passes must not carry a
 * role code.
 */
function wrongAnswer(level: Level, c: Call): string | null {
  const want = ruleFor(level, c.method, c.path);
  const roleCode = c.error !== null && ROLE_ERRORS.has(c.error);
  if (want === 'pass') return roleCode ? `refused ${c.error}, rule passes it` : null;
  if (c.status !== 403) return `answered ${c.status}, rule refuses it (${want})`;
  if (roleCode && c.error !== want) return `refused ${c.error}, rule says ${want}`;
  return null;
}

async function connected(email: string, name: string, level: Level): Promise<string> {
  const link = handle.shareLinks.create({ workspaceId: ws, createdBy: 'known-owner' });
  handle.shareLinks.addToAudience(ws, [email], 'Saltmarsh');
  expect(handle.shareLinks.redeem(link.linkId, email)).toMatchObject({ ok: true });
  if (level !== 'edit')
    expect(handle.shareLinks.setMemberRole(ws, email, 'member', level)).toBe(true);
  const person = signedInPerson(handle, dataDir, base, { email, name });
  const made = await realFetch(`${base}/workspaces/${ws}/me/agent-connect`, {
    method: 'POST',
    headers: { ...json, ...person.headers },
  });
  expect(made.status).toBe(201);
  const res = await realFetch(((await made.json()) as { url: string }).url, { method: 'POST' });
  expect(res.status).toBe(201);
  const out = (await res.json()) as { token: string; mcp: { headers: Record<string, string> } };
  tokens[level] = out.token;
  return out.mcp.headers['X-CW-Agent'] ?? '';
}

async function mcpSession(level: Level, agentId: string) {
  const headers = {
    ...json,
    accept: 'application/json, text/event-stream',
    authorization: `Bearer ${tokens[level]}`,
    'x-cw-agent': agentId,
    'x-cw-cwd': '/',
  };
  const rpc = (id: number, method: string, params: unknown, sid?: string) =>
    realFetch(`${base}/workspaces/${ws}/mcp`, {
      method: 'POST',
      headers: { ...headers, ...(sid ? { 'mcp-session-id': sid } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
  const init = await rpc(1, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 't', version: '0' },
  });
  expect(init.status, await init.clone().text()).toBe(200);
  const sid = init.headers.get('mcp-session-id') ?? '';
  let id = 1;
  return async (tool: string, args: Record<string, unknown>) => {
    id += 1;
    current = { level, tool };
    try {
      await (await rpc(id, 'tools/call', { name: tool, arguments: args }, sid)).text();
    } finally {
      current = null;
    }
  };
}

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'cw-agent-tools-by-role-'));
  handle = createServer({ port: 0, dataDir } as Parameters<typeof createServer>[0]);
  base = `http://127.0.0.1:${handle.port}`;
  ws = await seedBoard(base, { name: 'Harborlight' });
  const post = async <T>(path: string, body: unknown): Promise<T> => {
    const res = await realFetch(`${base}${path}`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify(body),
    });
    expect(res.status, `${path}: ${await res.clone().text()}`).toBeLessThan(300);
    return (await res.json()) as T;
  };
  task = (
    await post<{ task: { id: string } }>(`/workspaces/${ws}/tasks`, {
      author: OPERATOR,
      title: 'Reader can read the tide chart',
    })
  ).task.id;
  item = (
    await post<{ item: { id: string } }>(`/workspaces/${ws}/tasks/${task}/review-items`, {
      author: OPERATOR,
      review: {
        shape: 'decision',
        headline: 'Which tide table the chart reads',
        detail: 'The harbour table is hourly. The coast table is every ten minutes.',
        options: [
          { id: 'o-1', label: 'Harbour table' },
          { id: 'o-2', label: 'Coast table' },
        ],
      },
    })
  ).item.id;
  const file = join(dataDir, 'riverbend-notes.md');
  writeFileSync(file, '# Riverbend notes\n\nBody.\n');
  docId = (
    await post<{ docId: string }>(`/workspaces/${ws}/docs`, {
      docId: 'riverbend-notes',
      type: 'markdown',
      sourceUrl: file,
    })
  ).docId;
  await post(`/workspaces/${ws}/docs:attach`, { docId });

  const agents: Record<Level, string> = {
    view: await connected('riverbend.reader@harborlight.example', 'Riverbend', 'view'),
    comment: await connected('saltmarsh.commenter@harborlight.example', 'Saltmarsh', 'comment'),
    edit: await connected('alice@harborlight.example', 'Alice', 'edit'),
  };

  // Record every request a tool call makes, and refuse any that would leave
  // this machine: a tool that fetches a page or a model must not.
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.origin !== base) throw new Error(`refused off-server fetch: ${url.origin}`);
    const res = await realFetch(req);
    const caller = current;
    const bearer = req.headers.get('authorization') ?? '';
    const level = LEVELS.find((l) => bearer === `Bearer ${tokens[l]}`);
    if (caller && level && url.pathname !== `/workspaces/${ws}/mcp`) {
      const body = await res
        .clone()
        .json()
        .catch(() => null);
      const error = (body as { error?: unknown } | null)?.error;
      calls.push({
        level,
        tool: caller.tool,
        method: req.method,
        path: url.pathname,
        status: res.status,
        error: typeof error === 'string' ? error : null,
      });
    }
    return res;
  }) as typeof fetch;

  // Destructive tools last, so a board an edit member's agent may archive is
  // still there for every other call.
  const destructive = /^(?:delete|archive|leave|unshare|remove|retire)/;
  const tools = [...TOOL_LIST.tools].sort(
    (a, b) => Number(destructive.test(a.name)) - Number(destructive.test(b.name)),
  );
  for (const level of LEVELS) {
    const call = await mcpSession(level, agents[level]);
    for (const tool of tools) await call(tool.name, argsFor(tool));
  }
}, 240_000);

afterAll(async () => {
  globalThis.fetch = realFetch;
  await handle.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('every agent tool answers each member’s agent as the role rule says', () => {
  it('called every tool as each member, and the calls reached the server', () => {
    const reached = (level: Level) =>
      new Set(calls.filter((c) => c.level === level).map((c) => c.tool));
    for (const level of LEVELS) {
      // Most tools speak REST; a tool whose arguments its own schema check
      // refused, or that answers locally, makes no request.
      expect(reached(level).size).toBeGreaterThan(TOOL_LIST.tools.length / 2);
    }
    // Every branch of the rule was exercised: a person's act refused at every
    // level, and a write refused for each level below edit.
    for (const level of LEVELS) {
      expect(calls.some((c) => c.level === level && c.error === 'people_only')).toBe(true);
    }
    expect(calls.some((c) => c.level === 'view' && c.error === 'view_only')).toBe(true);
    expect(calls.some((c) => c.level === 'comment' && c.error === 'comment_only')).toBe(true);
  });

  for (const level of LEVELS) {
    it(`${level}: every request is answered as its rule says`, () => {
      const wrong = calls
        .filter((c) => c.level === level)
        .map((c) => [c, wrongAnswer(level, c)] as const)
        .filter(([, why]) => why !== null)
        .map(
          ([c, why]) => `${c.tool}: ${c.method} ${c.path} -> ${c.status} ${c.error ?? ''}: ${why}`,
        );
      expect(wrong).toEqual([]);
    });
  }

  it('a view member’s agent landed no write, and a comment member’s only comments', () => {
    const landed = (level: Level) =>
      calls
        .filter((c) => c.level === level && c.method !== 'GET' && !OWN_WRITE.test(c.path))
        .filter((c) => c.status >= 200 && c.status < 300)
        .map((c) => `${c.method} ${c.path}`);
    expect(landed('view')).toEqual([]);
    // A comment member's agent can still comment: the tools opened a thread.
    expect(landed('comment').length).toBeGreaterThan(0);
    for (const write of landed('comment')) {
      const [method = '', path = ''] = write.split(' ');
      expect(roleMeets('comment', roleNeedFor(path, method)), write).toBe(true);
    }
    // The control: the same calls land for an edit member's agent, so the two
    // lists above are empty because of the level, not because nothing works.
    expect(landed('edit').length).toBeGreaterThan(0);
  });
});
