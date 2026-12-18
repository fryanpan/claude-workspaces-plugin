/**
 * `middleware/confined-agent-door.ts` on its own: every tool the MCP lists
 * and every row of the route table, put to the door as the confined agent
 * and as another one. `confined-agent-server.test.ts` drives the same door
 * through a real server.
 */
import { describe, expect, it } from 'bun:test';
import { resolveAgentAuthor } from '../../mcp/src/author.ts';
import { TOOL_LIST } from '../../mcp/src/tool-schemas.ts';
import { confinedFetch } from '../src/connector/session-factory.ts';
import { CONFINED_ERROR, confinedAgentDoor } from '../src/middleware/confined-agent-door.ts';
import { ROUTE_TABLE } from '../src/route-table-rows.ts';
import { identityHeaders, initializeBody } from './connector-harness.ts';

const idOf = (name: string) => resolveAgentAuthor({ CW_AGENT_NAME: name, CW_AUTHOR: 'agent' }).id;
const READER_NAME = 'Harborlight Reader';
const READER = idOf(READER_NAME);
const OTHER = idOf('Riverbend Alpha');
const FOUR = ['post_inbox_rows', 'read_inbox_rows', 'attach_agent', 'heartbeat'];
const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'];

/** Tokens here are the agent id behind a scheme: verifying is stood in for. */
const door = (confined: string | null = READER) =>
  confinedAgentDoor({
    isConfined: (id) => id === confined,
    agentOfToken: (bearer) => bearer.replace(/^at1\./, ''),
    agentOfBoardToken: (bearer) => bearer.replace(/^at2\./, ''),
    agentOfSession: (sid) => (sid === 'sid-reader' ? READER : undefined),
    log: () => {},
  });
const as = (id: string, scheme = 'at1') => ({ authorization: `Bearer ${scheme}.${id}` });

const request = (
  method: string,
  path: string,
  headers: Record<string, string> = as(READER),
  body?: unknown,
) =>
  new Request(`http://127.0.0.1${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const toolCall = (name: string, args: Record<string, unknown> = {}, id = 7) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name, arguments: args },
});
interface ToolAnswer {
  id: number;
  result: { isError: boolean; content: { text: string }[] };
}
const refusalIn = (a: ToolAnswer) =>
  JSON.parse(a.result.content[0]?.text ?? '{}') as { error: string; tool: string };

/** The refusal of one tool call, or null when the door lets it on. */
async function callTool(name: string, args?: Record<string, unknown>, headers = as(READER)) {
  const res = await door()(request('POST', '/mcp', headers, toolCall(name, args)));
  return res ? refusalIn((await res.json()) as ToolAnswer) : null;
}

describe('tools', () => {
  it('refuses every tool the MCP lists except the four, naming it', async () => {
    const names = TOOL_LIST.tools.map((t) => t.name);
    expect(names.length).toBeGreaterThan(100);
    const admitted: string[] = [];
    for (const name of names) {
      const refusal = await callTool(name);
      if (refusal === null) admitted.push(name);
      else expect(refusal).toMatchObject({ error: CONFINED_ERROR, tool: name });
    }
    expect(admitted.sort()).toEqual([...FOUR].sort());
  });

  it('lets another agent call every one of them', () => {
    for (const { name } of TOOL_LIST.tools) {
      expect(door()(request('POST', '/mcp', as(OTHER), toolCall(name)))).toBeNull();
    }
  });

  it('refuses a tool nobody has written yet, and a near miss of a listed one', async () => {
    expect(await callTool('a_tool_added_later')).toMatchObject({ tool: 'a_tool_added_later' });
    expect(await callTool('POST_INBOX_ROWS')).toMatchObject({ error: CONFINED_ERROR });
    expect(await callTool('constructor')).toMatchObject({ error: CONFINED_ERROR });
  });

  it('takes every argument the four tools declare', async () => {
    for (const tool of TOOL_LIST.tools.filter((t) => FOUR.includes(t.name))) {
      const declared = Object.keys(tool.inputSchema.properties ?? {});
      const args = Object.fromEntries(
        declared.map((k) => [
          k,
          k === 'agentId'
            ? READER
            : k === 'runtime'
              ? 'claude-code-local'
              : k === 'claimSeat'
                ? false
                : 'x',
        ]),
      );
      expect([tool.name, await callTool(tool.name, args)]).toEqual([tool.name, null]);
    }
  });

  it('refuses an argument that reaches further than the tool', async () => {
    // Any tool call with a docId subscribes the session to that doc.
    expect(await callTool('heartbeat', { workspaceId: 'w', docId: 'd' })).not.toBeNull();
    expect(await callTool('heartbeat', { workspaceId: 'w', agentId: OTHER })).not.toBeNull();
    expect(await callTool('attach_agent', { workspaceId: 'w', agentId: OTHER })).not.toBeNull();
    expect(await callTool('attach_agent', { workspaceId: 'w', runtime: 'webhook' })).not.toBeNull();
    expect(await callTool('attach_agent', { workspaceId: 'w', claimSeat: true })).not.toBeNull();
    expect(await callTool('attach_agent', { workspaceId: 'w' })).toBeNull();
  });

  it('refuses a whole batch for one refused call, answering each id', async () => {
    const batch = [toolCall('heartbeat', { workspaceId: 'w' }, 1), toolCall('delete_doc', {}, 2)];
    const res = await door()(request('POST', '/mcp', as(READER), batch));
    const answers = (await res?.json()) as ToolAnswer[];
    expect(answers.map((a) => a.id)).toEqual([1, 2]);
    expect(answers.map((a) => refusalIn(a).tool)).toEqual(['delete_doc', 'delete_doc']);
    const fine = [toolCall('heartbeat', { workspaceId: 'w' }, 1)];
    expect(await door()(request('POST', '/mcp', as(READER), fine))).toBeNull();
  });

  it('lets the handshake on, and refuses a method added later', async () => {
    const rpc = (body: unknown) => door()(request('POST', '/mcp', as(READER), body));
    expect(await rpc(initializeBody())).toBeNull();
    expect(await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeNull();
    expect(await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).toBeNull();
    const later = await rpc({ jsonrpc: '2.0', id: 1, method: 'resources/read' });
    expect(JSON.stringify(await later?.json())).toContain(CONFINED_ERROR);
  });

  it('leaves the body for the route to read', async () => {
    const req = request('POST', '/mcp', as(READER), toolCall('heartbeat', { workspaceId: 'w' }));
    expect(await door()(req)).toBeNull();
    expect(((await req.json()) as { method: string }).method).toBe('tools/call');
  });
});

describe('routes', () => {
  const example = (path: string) => path.replace('/a-1', `/${READER}`);
  const reached = async (headers: Record<string, string>) => {
    const open = new Set<string>();
    for (const { example: path, pattern } of ROUTE_TABLE) {
      for (const method of METHODS) {
        const body = method === 'GET' || method === 'HEAD' ? undefined : {};
        const res = await door()(request(method, example(path), headers, body));
        if (res === null) open.add(`${method} ${pattern}`);
        else expect(res.status).toBe(403);
      }
    }
    return [...open].sort();
  };

  it('reaches these rows of the route table and no other, by either token', async () => {
    const expected = [
      'DELETE /mcp',
      'DELETE /workspaces/:ws/mcp',
      'GET /api/agent-token',
      'GET /api/agents/:agentId/token',
      'GET /api/agents/:agentId/watches',
      'GET /events/agent/:agentId',
      'GET /inbox/rows',
      'GET /mcp',
      'GET /workspaces/:ws/mcp',
      'POST /api/agents/:agentId/watches',
      'POST /inbox/rows',
      'POST /mcp',
      'POST /workspaces/:ws/agents',
      'POST /workspaces/:ws/agents/:agentId/heartbeat',
      'POST /workspaces/:ws/comment-queue/:id/ack',
      'POST /workspaces/:ws/mcp',
      'POST /workspaces/:ws/voice-queue/:id/ack',
    ];
    expect(await reached(as(READER))).toEqual(expected);
    expect(await reached(as(READER, 'at2'))).toEqual(expected);
  });

  it('refuses a route nobody has written yet, naming it, and another agent is let on', async () => {
    const res = await door()(request('POST', '/a-route-added-later', as(READER), {}));
    expect(res?.status).toBe(403);
    expect(await res?.json()).toMatchObject({
      error: CONFINED_ERROR,
      route: 'POST /a-route-added-later',
    });
    expect(door()(request('POST', '/a-route-added-later', as(OTHER), {}))).toBeNull();
  });

  it('refuses another agent’s addresses and other spellings of its own', async () => {
    for (const path of [
      `/api/agents/${OTHER}/watches`,
      `/events/agent/${OTHER}`,
      '/inbox/rows/',
      '//inbox/rows',
      '/inbox/rows/x/body',
    ]) {
      expect([path, (await door()(request('GET', path)))?.status]).toEqual([path, 403]);
    }
  });

  it('holds an attach to itself and a watch to boards', async () => {
    const post = (path: string, body: unknown) => door()(request('POST', path, as(READER), body));
    const attach = '/workspaces/w/agents';
    expect(await post(attach, { agentId: READER, runtime: 'claude-code-local' })).toBeNull();
    expect((await post(attach, { agentId: OTHER }))?.status).toBe(403);
    expect((await post(attach, { agentId: READER, endpoint: 'x' }))?.status).toBe(403);
    expect((await post(attach, { agentId: READER, claimSeat: true }))?.status).toBe(403);
    expect(await post(attach, { agentId: READER, claimSeat: false })).toBeNull();
    expect((await post(attach, [READER]))?.status).toBe(403);
    const watches = `/api/agents/${READER}/watches`;
    expect(await post(watches, { add: ['ws:w'] })).toBeNull();
    expect((await post(watches, { add: ['ws:w', 'doc-1'] }))?.status).toBe(403);
    expect((await post(watches, { add: 'doc-1' }))?.status).toBe(403);
  });
});

describe('whose request it is', () => {
  const call = toolCall('create_tasks');

  it('reads the board token, the claimed identity and the session', async () => {
    const named: Record<string, string>[] = [
      as(READER, 'at2'),
      identityHeaders(READER_NAME, '/work/harborlight'),
      { 'mcp-session-id': 'sid-reader' },
      // Naming another agent does not get its session out.
      { ...as(OTHER), 'mcp-session-id': 'sid-reader' },
    ];
    for (const headers of named) {
      const res = await door()(request('POST', '/workspaces/w/mcp', headers, call));
      expect(refusalIn((await res?.json()) as ToolAnswer).tool).toBe('create_tasks');
    }
  });

  it('is nobody’s with no token and no name: that caller is not confined', () => {
    expect(door()(request('POST', '/workspaces/w/tasks', {}, {}))).toBeNull();
    expect(door(null)(request('POST', '/mcp', as(READER), call))).toBeNull();
  });
});

describe('confinedFetch', () => {
  it('names the agent on every call while it is confined, and only then', async () => {
    let confined = true;
    const sent: (string | null)[] = [];
    const inner = async (_url: string, init?: RequestInit) => {
      sent.push(new Headers(init?.headers).get('authorization'));
      return new Response('{}');
    };
    const fetchAs = confinedFetch(
      inner,
      () => confined,
      () => 'at1.x.y',
    );
    await fetchAs('http://127.0.0.1/workspaces/w/agents', { method: 'POST' });
    confined = false;
    await fetchAs('http://127.0.0.1/workspaces/w/agents', { method: 'POST' });
    expect(sent).toEqual(['Bearer at1.x.y', null]);
  });

  it('refuses a confined call it has no token for, rather than sending it unnamed', async () => {
    let calls = 0;
    const inner = async () => {
      calls += 1;
      return new Response('{}');
    };
    const unnamed = confinedFetch(
      inner,
      () => true,
      () => null,
    );
    expect((await unnamed('http://127.0.0.1/workspaces')).status).toBe(403);
    expect(calls).toBe(0);
  });
});
