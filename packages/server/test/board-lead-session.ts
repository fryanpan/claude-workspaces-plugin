/**
 * An MCP session opened on a board's own socket, as the node relay opens one
 * for a walled lead: its REST calls carry the board token the server holds
 * for the session, so they pass `middleware/lead-scope.ts` as that board's
 * lead. The shape `board-token-voice-verbs.test.ts` keeps inline.
 */
import { expect } from 'bun:test';
import { boardSocketPath } from '../src/board-sockets.ts';

export type ToolCall = (
  name: string,
  args: Record<string, unknown>,
) => Promise<{ isError: boolean; text: string; json: Record<string, unknown> | null }>;

export async function leadSession(
  socketDir: string,
  boardId: string,
  agentName: string,
  workDir: string,
): Promise<ToolCall> {
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'x-cw-agent': agentName,
    'x-cw-cwd': workDir,
  };
  const rpc = (id: number, method: string, params: unknown, sid?: string) =>
    fetch('http://board/mcp', {
      method: 'POST',
      unix: boardSocketPath(socketDir, boardId),
      headers: sid ? { ...headers, 'mcp-session-id': sid } : headers,
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    } as RequestInit);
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
    const res = await rpc(id, 'tools/call', { name, arguments: args }, sid);
    const body = (await res.json()) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
    };
    const text = (body.result?.content ?? []).map((c) => c.text ?? '').join('\n');
    let json: Record<string, unknown> | null = null;
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = null;
    }
    return { isError: body.result?.isError === true, text, json };
  };
}
