/**
 * The relay joins its session's board by itself, with no model turn.
 *
 * A project machine's lead is launched with no prompt, so it sits at its
 * prompt until something wakes it. But nothing on the board can: until the
 * session calls `attach_agent`, a comment addressed to it is refused as
 * "nobody on this board" and no board event reaches its stream. Measured on
 * a Fly machine (3 Dec 2026): the lead ran for a day with `attachments: []`
 * and billed no turn.
 *
 * So when the session's environment names a board (`CW_WORKSPACE_ID`) and an
 * agent (`CW_AGENT_NAME`), the relay calls `attach_agent` on that board as
 * soon as its upstream session is open, and again whenever it opens a new one
 * (a server restart). The attach subscribes the session to the board and, as
 * it does for any agent, takes the lead seat when the seat is empty or its
 * holder is gone (`attachAgent` in packages/server/src/task-agents.ts). A
 * seat a live agent holds is left alone.
 *
 * `CW_LEAD=1`, which the project machine's entrypoint sets for the lead it
 * launches, says the session expects that seat. It changes the call to
 * nothing: it makes the relay log when the seat was NOT taken, so a lead that
 * cannot lead says so. It is not `set_workspace_lead`, because that tool's
 * seat write (`PUT /workspaces/:ws/lead`) is outside a board socket's lease,
 * and widening the lease is a server change this does not need.
 *
 * The call is an ordinary `tools/call` request on the session the relay
 * already holds, so they carry the session's own credential: the board
 * socket's lease, or the agent's own token over TCP. Nothing new is trusted
 * and the server's roster defaults are unchanged. A session without both
 * variables makes no call.
 *
 * The answer is read here, not shown to the model, except for one case: an
 * attach DRAINS what was queued for this agent while it was away (comments
 * addressed to it, voice requests) and acks each row, so that answer is the
 * only delivery those rows get. When it carries any, the relay writes it to
 * the session as one channel frame, which wakes the agent to act on it.
 *
 * Only the node relay does this. The compiled relay (relay.swift) does not
 * yet; the project machine runs the node relay.
 */
import { type Rpc, isRecord, parse } from './relay-wire.ts';

export interface AutoAttachPlan {
  workspaceId: string;
  /** `CW_LEAD=1`: the session expects the board's lead seat. */
  lead: boolean;
}

const present = (v: string | undefined): string | undefined => {
  const t = v?.trim();
  return t ? t : undefined;
};

/** What the relay calls at startup, or null when the environment names no board or agent. */
export function autoAttachPlan(env: Record<string, string | undefined>): AutoAttachPlan | null {
  const workspaceId = present(env.CW_WORKSPACE_ID) ?? present(env.FEEDBACK_WORKSPACE_ID);
  const agent = present(env.CW_AGENT_NAME) ?? present(env.FEEDBACK_AGENT_NAME);
  if (!workspaceId || !agent) return null;
  return { workspaceId, lead: env.CW_LEAD?.trim() === '1' };
}

/** The tool's own answer, as the object it encoded in its first text block. */
function resultObject(answer: string): { isError: boolean; body: Record<string, unknown> | null } {
  const j = parse(answer);
  const result = isRecord(j) && isRecord(j.result) ? j.result : null;
  if (!result) return { isError: true, body: null };
  const content = Array.isArray(result.content) ? result.content : [];
  const first = content[0];
  const text = isRecord(first) && typeof first.text === 'string' ? first.text : '';
  const body = parse(text);
  return { isError: result.isError === true, body: isRecord(body) ? body : null };
}

const count = (v: unknown): number => (Array.isArray(v) ? v.length : 0);

export interface AutoAttachDeps {
  /** POSTs one JSON-RPC request on the open session; the answer's text, or null. */
  call: (body: string) => Promise<string | null>;
  /** Writes one message to the session's stdout. */
  write: (line: string) => void;
  log: (line: string) => void;
  now?: () => Date;
}

/** Runs the plan once. Never throws. */
export async function runAutoAttach(plan: AutoAttachPlan, deps: AutoAttachDeps): Promise<void> {
  const request: Rpc = {
    jsonrpc: '2.0',
    // A string id no client sends, so its answer cannot be mistaken for one.
    id: `cw-relay-auto-attach-${Date.now()}`,
    method: 'tools/call',
    params: { name: 'attach_agent', arguments: { workspaceId: plan.workspaceId } },
  };
  let answer: string | null;
  try {
    answer = await deps.call(JSON.stringify(request));
  } catch (e) {
    deps.log(`[relay] auto-attach: attach_agent on ${plan.workspaceId} failed: ${String(e)}`);
    return;
  }
  if (answer === null) {
    deps.log(`[relay] auto-attach: attach_agent on ${plan.workspaceId} got no answer`);
    return;
  }
  const { isError, body } = resultObject(answer);
  if (isError || !body) {
    deps.log(`[relay] auto-attach: attach_agent on ${plan.workspaceId} was refused`);
    return;
  }
  const seated = body.lead === true;
  deps.log(`[relay] auto-attach: attach_agent on ${plan.workspaceId} done (lead: ${seated})`);
  if (plan.lead && !seated) {
    deps.log(
      '[relay] auto-attach: CW_LEAD=1 but the seat was not taken: another live agent holds it',
    );
  }
  const backlog = count(body.queuedComments) + count(body.queuedVoice);
  if (backlog === 0) return;
  deps.write(
    JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/claude/channel',
      params: {
        source: 'claude-workspaces',
        sent_at: (deps.now?.() ?? new Date()).toISOString(),
        content:
          `This session joined board ${plan.workspaceId} at startup. ` +
          `${backlog} item(s) were waiting for you and are delivered only here; ` +
          `act on each where it lives:\n${JSON.stringify(body, null, 2)}`,
        meta: { workspace_id: plan.workspaceId, event: 'auto-attach' },
      },
    }),
  );
}
