/**
 * Every MCP tool, called by a lead by the seat against a real server.
 *
 * The lead is an agent on its own machine: it holds the lead seat and a board
 * token (`at2`), and opens an MCP session at its board's address. Every
 * request its tools send is recorded with the answer it got, and each tool is
 * held to its row in `seat-lead-tools.ts`. A tool with no row fails here, and
 * so does one refused for scope with no reason written down.
 *
 * Real server, port 0, a temp data dir, invented names. Requests to anywhere
 * but this server are refused before they leave.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TOOL_LIST } from '../../mcp/src/tool-schemas.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { SEAT_LEAD_TOOLS } from './seat-lead-tools.ts';

const AGENT = 'Harborlight Lead';
const AGENT_ID = 'agent-harborlight-lead';
const OPERATOR = { id: 'known-reviewer', name: 'Alice', kind: 'known', color: '#2e7dd7' };
const json = { 'content-type': 'application/json' };

interface Call {
  tool: string;
  method: string;
  path: string;
  status: number;
  /** The refusal's code, for a 403. */
  code: string;
}

let handle: ServerHandle;
let dataDir = '';
let workDir = '';
let base = '';
let token = '';
let harbor = '';
let river = '';
/** What the calls on this board name. */
const ids = {
  task: '',
  otherTask: '',
  item: '',
  doc: '',
  retiring: '',
  retired: '',
  set: '',
  retiredSet: '',
  board: '',
  thread: '',
  /** One no other call resolves. */
  openThread: '',
  comment: '',
  folder: '',
  leavingFolder: '',
  archivedFolder: '',
  riverDoc: '',
  riverThread: '',
};
const realFetch = globalThis.fetch;
const calls: Call[] = [];
let current: string | null = null;

async function local<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await realFetch(`${base}${path}`, {
    method,
    headers: json,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (res.status >= 300) throw new Error(`${method} ${path}: ${res.status} ${text}`);
  return JSON.parse(text) as T;
}

async function makeDoc(ws: string, alias: string): Promise<string> {
  const file = join(workDir, `${alias}.md`);
  writeFileSync(file, `# ${alias}\n\nBody.\n`);
  const made = await local<{ docId: string }>('POST', `/workspaces/${ws}/docs`, {
    docId: alias,
    sourceUrl: file,
    title: alias,
  });
  return made.docId;
}

async function makeSet(name: string): Promise<string> {
  const folderPath = join(workDir, name);
  mkdirSync(folderPath, { recursive: true });
  writeFileSync(join(folderPath, 'README.md'), `# ${name}\n`);
  return (
    await local<{ setId: string }>('POST', '/workspaces', { folderPath, hubWorkspaceId: harbor })
  ).setId;
}

async function makeFolder(name: string): Promise<string> {
  const made = await local<{ folders: Array<{ id: string; name: string }> }>(
    'POST',
    `/workspaces/${harbor}/library/folders`,
    { name },
  );
  return made.folders.find((f) => f.name === name)?.id ?? '';
}

async function makeThread(
  ws: string,
  docId: string,
): Promise<{ id: string; comments: { id: string }[] }> {
  return (
    await local<{ thread: { id: string; comments: { id: string }[] } }>(
      'POST',
      `/workspaces/${ws}/docs/${docId}/threads`,
      { author: OPERATOR, text: 'Is the body right?', anchor: { kind: 'subject' } },
    )
  ).thread;
}

const makeTask = async (title: string): Promise<string> =>
  (
    await local<{ task: { id: string } }>('POST', `/workspaces/${harbor}/tasks`, {
      author: OPERATOR,
      title,
    })
  ).task.id;

/** A value for a required argument that `argsOf` does not name. */
function valueFor(name: string, type: unknown): unknown {
  const known: Record<string, unknown> = {
    workspaceId: harbor,
    taskId: ids.task,
    docId: ids.doc,
    setId: ids.set,
    threadId: ids.thread,
    commentId: ids.comment,
    folderId: ids.folder,
    text: 'Riverbend note',
    title: 'Agent can read the Saltmarsh tide chart',
    reason: 'Harborlight check',
    path: join(workDir, 'none.md'),
  };
  if (name in known) return known[name];
  if (type === 'number' || type === 'integer') return 1;
  if (type === 'boolean') return false;
  if (type === 'array') return [];
  return type === 'object' ? {} : 'x';
}

/** Arguments a tool needs beyond its required ones, or a better value for
 *  one, so its request leaves and the routes this file is about answer 2xx. */
function argsOf(): Record<string, Record<string, unknown>> {
  const ref = { kind: 'url', url: 'https://riverbend.example/notes' };
  return {
    list_backlinks: { ref: { kind: 'doc', docId: ids.doc } },
    point_at: { taskId: ids.task },
    report_dispatch: {
      prNumber: 7,
      headCommit: 'abcdef1',
      checks: [{ name: 'lint', status: 'pass' }],
      doneWhen: [{ id: 'd-1', verdict: 'met', note: 'Read the chart.' }],
    },
    report_done_when: { lines: [{ id: 'd-1', verdict: 'met', proof: 'Read the chart.' }] },
    set_goal_list: { goals: [{ title: 'The Harborlight tide chart is right' }] },
    revise_review_item: { reviewItemId: ids.item, detail: 'The harbour table is hourly.' },
    withdraw_review_item: { reviewItemId: ids.item, reason: 'Harborlight check' },
    answer_review_item: { taskId: ids.task, reviewItemId: ids.item },
    request_more_info: { taskId: ids.task, reviewItemId: ids.item },
    set_review_item_criteria: { criteria: 'Plain words.' },
    set_doc_metadata: { fields: { status: 'draft' } },
    set_attachment_groups: { groups: [{ title: 'Read first', paths: ['README.md'] }] },
    archive_doc: { docId: ids.retiring },
    unarchive_doc: { docId: ids.retired },
    unarchive_attachment_set: { setId: ids.retiredSet },
    create_folder: { name: 'Saltmarsh charts' },
    rename_folder: { name: 'Harbour charts' },
    move_folder: { parentId: null },
    archive_folder: { folderId: ids.leavingFolder },
    unarchive_folder: { folderId: ids.archivedFolder },
    get_whiteboard: { docId: ids.board },
    draw_on_whiteboard: {
      docId: ids.board,
      shapes: [{ kind: 'box', x: 0, y: 0, text: 'Harborlight' }],
    },
    move_doc_to_folder: { folderId: ids.folder },
    set_thread_progress: { threadId: ids.openThread, state: 'working' },
    post_inbox_rows: { rows: [], dismiss: [] },
    answer_voice: { queueId: 'lc-none', text: 'Yes.' },
    read_chat_attachment: { fileId: 'lf-AAAAaaaaBBBB' },
    confirm_person: { email: 'alice@harborlight.example' },
    rank_review_item: { key: ids.item, rank: 1 },
    coach_moment: {
      goal: 1,
      matched: 'read the chart',
      observed: 'Reading the Harborlight chart',
      line: 'Hi, I’m noticing you read the chart first. Want to keep going?',
    },
    set_parallelism_cap: { cap: 2 },
    set_sharing_enabled: { enabled: false, workspaceId: harbor },
    set_workspace_lead: { leadAgentId: 'agent-riverbend' },
    set_share_member_role: { email: 'alice@harborlight.example', role: 'view' },
    remove_share_member: { email: 'alice@harborlight.example' },
    link_review_item: {
      item: { workspaceId: harbor, taskId: ids.task, reviewItemId: ids.item },
    },
    broker_call: { verb: 'gmail.get_thread', args: { id: 'x' } },
    attach_app: { docId: 'saltmarsh-app', origin: 'http://localhost:4173' },
    attach_markdown: { docId: 'harbor-new', path: join(workDir, 'harbor-new.md') },
    attach_mockup: { docId: 'harbor-mock', sourceHtmlPath: join(workDir, 'mock.html') },
    create_diff_review: { repo: workDir, base: 'HEAD' },
    set_doc_content: { markdown: '# harbor-plan\n\nBody.\n' },
    block_task: { blockedBy: ids.otherTask },
    declare_wait: { waitingOn: 'the Riverbend tide data', hours: 1 },
    unarchive_task: { taskId: ids.otherTask },
    archive_task: { taskId: ids.otherTask },
    rewrite_task: { title: 'Reader can read the tide chart' },
    task_transition: { to: 'in-progress' },
    set_task_goal: { goal: 'chores' },
    set_task_schedule: { rule: null },
    link_refs: { ref },
    unlink_refs: { ref },
    create_tasks: { tasks: [{ title: 'Agent can file the Saltmarsh chart' }] },
    resolve_all_suggestions: { action: 'reject' },
    apply_block_edits: { edits: [{ op: 'insert_at_end', markdown: 'Riverbend line.' }] },
  };
}

type Tool = (typeof TOOL_LIST.tools)[number];

function argsFor(tool: Tool, better: Record<string, Record<string, unknown>>) {
  const schema = tool.inputSchema as {
    properties?: Record<string, { type?: unknown }>;
    required?: string[];
  };
  const out: Record<string, unknown> = {};
  for (const name of schema.required ?? []) {
    out[name] = valueFor(name, schema.properties?.[name]?.type);
  }
  return { ...out, ...(better[tool.name] ?? {}) };
}

type CallTool = (
  name: string,
  args: Record<string, unknown>,
) => Promise<{ isError: boolean; text: string }>;

/** An MCP session at Harborlight's address, as the agent `token` names. */
async function mcpSession(): Promise<CallTool> {
  const headers = {
    ...json,
    accept: 'application/json, text/event-stream',
    authorization: `Bearer ${token}`,
    'x-cw-agent': AGENT,
    'x-cw-cwd': '/',
  };
  const rpc = (id: number, method: string, params: unknown, sid?: string) =>
    realFetch(`${base}/workspaces/${harbor}/mcp`, {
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
  return async (name, args) => {
    id += 1;
    current = name;
    try {
      const res = await rpc(id, 'tools/call', { name, arguments: args }, sid);
      const body = (await res.json()) as {
        result?: { isError?: boolean; content?: Array<{ text?: string }> };
      };
      return {
        isError: body.result?.isError === true,
        text: (body.result?.content ?? []).map((c) => c.text ?? '').join('\n'),
      };
    } finally {
      current = null;
    }
  };
}

let call: CallTool;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'cw-seat-lead-'));
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'cw-seat-lead-work-')));
  handle = createServer({ port: 0, dataDir });
  base = `http://127.0.0.1:${handle.port}`;
  const board = async (name: string) =>
    (
      await local<{ workspace: { id: string } }>('POST', '/workspaces', {
        name,
        leadAgentId: AGENT_ID,
      })
    ).workspace.id;
  harbor = await board('Harborlight');
  river = await board('Riverbend');
  token = (
    await local<{ token: string }>('POST', '/api/board-tokens', {
      agentId: AGENT_ID,
      boardId: harbor,
      label: 'every tool',
    })
  ).token;

  ids.task = await makeTask('Reader can read the tide chart');
  ids.otherTask = await makeTask('Reader can read the coast table');
  ids.item = (
    await local<{ item: { id: string } }>(
      'POST',
      `/workspaces/${harbor}/tasks/${ids.task}/review-items`,
      {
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
      },
    )
  ).item.id;
  ids.doc = await makeDoc(harbor, 'harbor-plan');
  ids.retiring = await makeDoc(harbor, 'harbor-retiring');
  ids.retired = await makeDoc(harbor, 'harbor-retired');
  await local('POST', `/workspaces/${harbor}/docs/${ids.retired}/archive`, { author: OPERATOR });
  ids.set = await makeSet('charts');
  ids.retiredSet = await makeSet('tables');
  await local('POST', `/workspaces/${harbor}/attachments/${ids.retiredSet}/archive`, {
    author: OPERATOR,
  });
  ids.board = (
    await local<{ docId: string }>('POST', `/workspaces/${harbor}/whiteboards`, { title: 'Tides' })
  ).docId;
  const thread = await makeThread(harbor, ids.doc);
  ids.thread = thread.id;
  ids.comment = thread.comments[0]?.id ?? '';
  ids.openThread = (await makeThread(harbor, ids.doc)).id;
  ids.folder = await makeFolder('Charts');
  ids.leavingFolder = await makeFolder('Old charts');
  ids.archivedFolder = await makeFolder('Older charts');
  await local('POST', `/workspaces/${harbor}/library/folders/${ids.archivedFolder}/archive`, {});
  ids.riverDoc = await makeDoc(river, 'river-plan');
  ids.riverThread = (await makeThread(river, ids.riverDoc)).id;

  // Record every request a tool call makes, and refuse any that would leave
  // this machine: a tool that fetches a page or a model must not.
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.origin !== base) throw new Error(`refused off-server fetch: ${url.origin}`);
    const tool = current;
    const res = await realFetch(req);
    if (tool === null || req.headers.get('authorization') !== `Bearer ${token}`) return res;
    const body: unknown =
      res.status === 403
        ? await res
            .clone()
            .json()
            .catch(() => null)
        : null;
    const error = (body as { error?: unknown } | null)?.error;
    calls.push({
      tool,
      method: req.method,
      path: url.pathname,
      status: res.status,
      code: typeof error === 'string' ? error : '',
    });
    return res;
  }) as typeof fetch;

  call = await mcpSession();
  // The session attaches first, as a lead's does. The tools that retire
  // something run last, and leaving the board after all of them.
  const order = (name: string): number => {
    if (name === 'attach_agent') return 0;
    if (name === 'leave_workspace') return 3;
    return /^(?:delete|archive|unshare|remove|withdraw)/.test(name) ? 2 : 1;
  };
  const tools = [...TOOL_LIST.tools].sort((a, b) => order(a.name) - order(b.name));
  const better = argsOf();
  for (const tool of tools) await call(tool.name, argsFor(tool, better));
}, 240_000);

afterAll(async () => {
  globalThis.fetch = realFetch;
  await handle.stop();
  for (const d of [dataDir, workDir]) rmSync(d, { recursive: true, force: true });
});

const sentBy = (tool: string) => calls.filter((c) => c.tool === tool);
const line = (c: Call) => `${c.tool}: ${c.method} ${c.path} -> ${c.status} ${c.code}`.trim();

describe('every MCP tool, called by a lead off this machine', () => {
  it('has a row saying whether that lead may use it, and no row for a tool that is gone', () => {
    expect(Object.keys(SEAT_LEAD_TOOLS).sort()).toEqual(TOOL_LIST.tools.map((t) => t.name).sort());
  });

  it('refuses no open tool, except for the one reason its row gives', () => {
    const wrong = calls.filter((c) => {
      const row = SEAT_LEAD_TOOLS[c.tool];
      return c.status === 403 && row?.use !== 'refused' && c.code !== unlessOf(c.tool);
    });
    expect(wrong.map(line)).toEqual([]);
  });

  it('reaches the server with every tool that is not local', () => {
    const silent = TOOL_LIST.tools.map((t) => t.name).filter((name) => sentBy(name).length === 0);
    const local = Object.entries(SEAT_LEAD_TOOLS).filter(([, row]) => row.use === 'local');
    expect(silent.sort()).toEqual(local.map(([name]) => name).sort());
  });

  it('answers each request a lead was let through for', () => {
    const wrong = Object.entries(SEAT_LEAD_TOOLS).flatMap(([name, row]) => {
      if (row.use !== 'open' || !row.sends) return [];
      const [method, path, status] = row.sends;
      const ok = (c: Call) =>
        status === undefined ? c.status >= 200 && c.status < 300 : c.status === status;
      const hit = sentBy(name).filter((c) => c.method === method && path.test(c.path));
      return hit.some(ok)
        ? []
        : [`${name}: ${sentBy(name).map(line).join('; ') || 'sent nothing'}`];
    });
    expect(wrong).toEqual([]);
  });

  it('refuses each closed tool, and its row says why', () => {
    const wrong = Object.entries(SEAT_LEAD_TOOLS).flatMap(([name, row]) => {
      if (row.use !== 'refused') return [];
      if (row.because.trim().length < 20) return [`${name}: no reason written`];
      // The watch a call on a doc starts is not the tool's own request.
      const was = sentBy(name).filter((c) => !c.path.endsWith('/watches'));
      return was.some((c) => c.status === 403) ? [] : [`${name}: ${was.map(line).join('; ')}`];
    });
    expect(wrong).toEqual([]);
  });

  it('is refused the same tools on another board, even one it also leads', async () => {
    const before = calls.length;
    for (const [tool, args] of [
      ['next_tasks', {}],
      ['heartbeat', {}],
      ['set_thread_progress', { docId: ids.riverDoc, threadId: ids.riverThread, state: 'working' }],
    ] as const) {
      const res = await call(tool, { workspaceId: river, ...args });
      expect(res.isError, `${tool}: ${res.text}`).toBe(true);
      expect(res.text, tool).toContain('403');
    }
    expect(calls.slice(before).filter((c) => c.status < 300)).toEqual([]);
  }, 30_000);
});

function unlessOf(tool: string): string | undefined {
  const row = SEAT_LEAD_TOOLS[tool];
  return row?.use === 'open' ? row.unless?.code : undefined;
}
