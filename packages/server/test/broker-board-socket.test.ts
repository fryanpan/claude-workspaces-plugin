/**
 * A walled lead calls the broker through its board's socket session, and the
 * call is held to the policy for its own board (`routes/broker.ts`,
 * `middleware/board-agent-door.ts`).
 *
 * The session is opened on a board's socket and driven as JSON-RPC, the way
 * the lead's node relay drives it; its REST calls carry the board token the
 * server holds for it. The policies are signed straight into the store with
 * the server's own key, as the owner's page would leave them. The transport
 * is a fake: no test reaches Google. All fixtures synthetic; port 0.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { boardSocketPath } from '../src/board-sockets.ts';
import type { BrokerArgs } from '../src/broker/catalog.ts';
import type { BrokerTransport } from '../src/broker/google.ts';
import { BrokerPolicyStore } from '../src/broker/policy-store.ts';
import type { VerbPolicy } from '../src/broker/policy.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { loadCookieKey } from '../src/share/link-session.ts';

const AGENT = 'Harborlight Lead';
const json = { 'content-type': 'application/json' };

let h: ServerHandle;
let dataDir: string;
let workDir: string;
let socketRoot: string;
let socketDir: string;
let base: string;
let harborlight: string;
let riverbend: string;
const performed: BrokerArgs[] = [];

const transport: BrokerTransport = {
  ready: () => true,
  perform: async (args) => {
    performed.push(args);
    return { ok: true, result: { threadId: 'abc123', messages: [] } };
  },
  secrets: () => [],
};

const tcp = (path: string, init: RequestInit = {}) =>
  fetch(`${base}${path}`, { ...init, headers: { ...json, ...(init.headers ?? {}) } });

const on = (board: string, path: string, init: RequestInit = {}) =>
  fetch(`http://board${path}`, {
    ...init,
    unix: boardSocketPath(socketDir, board),
    headers: { ...json, ...(init.headers ?? {}) },
  } as RequestInit);

async function board(name: string): Promise<string> {
  const res = await tcp('/workspaces', { method: 'POST', body: JSON.stringify({ name }) });
  return ((await res.json()) as { workspace: { id: string } }).workspace.id;
}

function setPolicy(verb: 'gmail.get_thread', policy: VerbPolicy): void {
  new BrokerPolicyStore(dataDir, loadCookieKey(dataDir)).set(verb, policy, 'owner');
}

/** An MCP session opened on `boardId`'s socket, as the node relay opens one. */
async function session(boardId: string) {
  const headers = {
    ...json,
    accept: 'application/json, text/event-stream',
    'x-cw-agent': AGENT,
    'x-cw-cwd': workDir,
  };
  const init = await on(boardId, '/mcp', {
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
  let id = 1;
  return async (args: Record<string, unknown>) => {
    id += 1;
    const res = await on(boardId, '/mcp', {
      method: 'POST',
      headers: { ...headers, 'mcp-session-id': sid },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: 'broker_call', arguments: args },
      }),
    });
    const body = (await res.json()) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
    };
    const text = (body.result?.content ?? []).map((c) => c.text ?? '').join('\n');
    return { isError: body.result?.isError === true, text };
  };
}

const READ = { verb: 'gmail.get_thread', args: { threadId: 'abc123' } };

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'broker-sock-'));
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'broker-sock-work-')));
  socketRoot = mkdtempSync(
    process.platform === 'darwin' ? '/private/tmp/bbs-' : join(tmpdir(), 'bbs-'),
  );
  socketDir = join(socketRoot, 'boards');
  h = createServer({
    port: 0,
    dataDir,
    boardSocketDir: socketDir,
    brokerTransport: transport,
    brokerLog: () => {},
  });
  base = `http://127.0.0.1:${h.port}`;
  harborlight = await board('Harborlight');
  riverbend = await board('Riverbend');
});

afterAll(async () => {
  await h.stop();
  for (const d of [dataDir, workDir, socketRoot]) rmSync(d, { recursive: true, force: true });
});

describe("a walled lead's socket session calls the broker under its own board's policy", () => {
  it('gets an answer when the policy names its board', async () => {
    setPolicy('gmail.get_thread', { enabled: true, perHour: 50, boards: [harborlight] });
    const before = performed.length;
    const call = await session(harborlight);
    const res = await call(READ);
    expect(res.isError, res.text).toBe(false);
    expect(res.text).toContain('abc123');
    expect(performed.length).toBe(before + 1);
  }, 30_000);

  it("refuses another board's session, and calls nothing", async () => {
    setPolicy('gmail.get_thread', { enabled: true, perHour: 50, boards: [harborlight] });
    const before = performed.length;
    const call = await session(riverbend);
    const res = await call(READ);
    expect(res.isError).toBe(true);
    expect(res.text).toContain('outside-policy');
    expect(performed.length).toBe(before);
  }, 30_000);

  it('refuses every walled lead under a policy that names no board', async () => {
    setPolicy('gmail.get_thread', { enabled: true, perHour: 50 });
    const call = await session(harborlight);
    const res = await call(READ);
    expect(res.isError).toBe(true);
    expect(res.text).toContain('outside-policy');
  }, 30_000);

  it("counts the hourly cap per board, so one board's calls never use up another's", async () => {
    setPolicy('gmail.get_thread', { enabled: true, perHour: 1, boards: [harborlight, riverbend] });
    const here = await session(harborlight);
    const there = await session(riverbend);
    // Earlier cases' Harborlight calls count against this hour.
    const over = await here(READ);
    expect(over.isError).toBe(true);
    expect(over.text).toContain('too-many-calls');
    const first = await there(READ);
    expect(first.isError, first.text).toBe(false);
    const second = await there(READ);
    expect(second.text).toContain('too-many-calls');
  }, 30_000);

  it('refuses a policy write from the session: no MCP verb or socket route sets one', async () => {
    const put = await on(harborlight, '/broker/policies/gmail.get_thread', {
      method: 'PUT',
      body: JSON.stringify({ enabled: true, perHour: 50, boards: [riverbend] }),
    });
    expect(put.status).toBe(403);
    const call = await session(harborlight);
    const res = await call({ ...READ, policy: { enabled: true } });
    expect(res.isError).toBe(true);
  }, 30_000);
});

describe('the other doors stay shut', () => {
  it('refuses a call straight on the socket, which carries no held token', async () => {
    setPolicy('gmail.get_thread', { enabled: true, perHour: 50, boards: [harborlight] });
    const res = await on(harborlight, '/broker/call', {
      method: 'POST',
      body: JSON.stringify({ agentId: 'agent-harborlight', ...READ }),
    });
    expect(res.status).toBe(403);
  });

  it('refuses a board token the server does not hold, on loopback, for the same board', async () => {
    setPolicy('gmail.get_thread', { enabled: true, perHour: 50, boards: [harborlight] });
    const minted = await tcp('/api/board-tokens', {
      method: 'POST',
      body: JSON.stringify({ agentId: 'agent-harborlight', boardId: harborlight }),
    });
    expect(minted.ok).toBe(true);
    const { token } = (await minted.json()) as { token: string };
    expect(typeof token).toBe('string');
    const before = performed.length;
    const res = await tcp('/broker/call', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ agentId: 'agent-harborlight', ...READ }),
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe('out_of_board_token_scope');
    expect(performed.length).toBe(before);
  });
});
