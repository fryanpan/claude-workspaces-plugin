/**
 * `broker_call` — act on the owner's Gmail or Calendar through the server
 * (`POST /broker/call`). The server holds the credential and checks the
 * verb's policy; this arm forwards the verb and arguments as given and adds
 * nothing a caller could lean on. No MCP verb reads or writes a policy.
 */
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { brokerClient } from '../server-client.ts';
import type { InboxToolContext } from './inbox.ts';

export async function handleBrokerTool(
  name: string,
  a: Record<string, unknown>,
  ctx: InboxToolContext,
): Promise<CallToolResult | undefined> {
  if (name !== 'broker_call') return undefined;
  if (typeof a.verb !== 'string' || a.verb === '') return ctx.err('verb is required');
  const res = await brokerClient(ctx.http).broker.call.$post({
    json: { agentId: ctx.AUTHOR.id, verb: a.verb, args: a.args ?? {} },
  });
  return ctx.ok(await res.json());
}
