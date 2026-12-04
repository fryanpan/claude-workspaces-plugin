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
 * agent (`CW_AGENT_NAME`), the relay calls `attach_agent` on that board once
 * its upstream session is open. It calls again when it opens a new session
 * (a server restart), but never sooner than `MIN_GAP_MS` after the last call,
 * so a session the server keeps refusing does not attach in a loop.
 *
 * - **The seat only for the lead.** `claimSeat` is true only with
 *   `CW_LEAD=1`, which the project machine's entrypoint sets for the lead it
 *   launches. Then the attach takes an empty seat, or one whose holder is
 *   gone; a seat a live agent holds is left alone. Any other session (a Mac
 *   session that names a board and an agent) attaches and never takes the
 *   seat. Not `set_workspace_lead`: its seat write is outside a board
 *   socket's lease, and the attach's own claim is enough.
 * - **The backlog on the channel.** An attach drains what was queued for the
 *   agent while it was away. `backlog: 'channel'` has the server-side
 *   connector send those rows as channel frames and ack each comment row
 *   only after its frame went out (attach-backlog.ts), because nobody reads
 *   this call's answer.
 * - **The session's own credential.** The call is an ordinary `tools/call`
 *   on the session the relay holds: the board socket's lease, or the agent's
 *   own token over TCP. Nothing new is trusted.
 *
 * The compiled relay (relay.swift) does the same; relay-stdio.test.ts holds
 * both to it.
 */
import { type Rpc, isRecord, parse } from './relay-wire.ts';

/** The shortest gap between two startup attaches from one relay. */
export const MIN_GAP_MS = 30_000;

export interface AutoAttachPlan {
  workspaceId: string;
  /** `CW_LEAD=1`: the session may take the board's lead seat. */
  lead: boolean;
}

const present = (v: string | undefined): string | undefined => {
  const t = v?.trim();
  return t ? t : undefined;
};

/** What the relay attaches to, or null when the environment names no board or agent. */
export function autoAttachPlan(env: Record<string, string | undefined>): AutoAttachPlan | null {
  const workspaceId = present(env.CW_WORKSPACE_ID) ?? present(env.FEEDBACK_WORKSPACE_ID);
  const agent = present(env.CW_AGENT_NAME) ?? present(env.FEEDBACK_AGENT_NAME);
  if (!workspaceId || !agent) return null;
  return { workspaceId, lead: env.CW_LEAD?.trim() === '1' };
}

/** The request the relay posts. */
export function autoAttachRequest(plan: AutoAttachPlan, n: number): Rpc {
  return {
    jsonrpc: '2.0',
    // A string id no client sends, so its answer cannot be mistaken for one.
    id: `cw-relay-auto-attach-${n}`,
    method: 'tools/call',
    params: {
      name: 'attach_agent',
      arguments: { workspaceId: plan.workspaceId, claimSeat: plan.lead, backlog: 'channel' },
    },
  };
}

/** The log line for the answer: what happened, never the answer's contents. */
export function autoAttachOutcome(plan: AutoAttachPlan, answer: string | null): string {
  const where = `attach_agent on ${plan.workspaceId}`;
  if (answer === null) return `auto-attach: ${where} got no answer`;
  const j = parse(answer);
  const result = isRecord(j) && isRecord(j.result) ? j.result : null;
  if (!result || result.isError === true) return `auto-attach: ${where} was refused`;
  const first = Array.isArray(result.content) ? result.content[0] : undefined;
  const body = parse(isRecord(first) && typeof first.text === 'string' ? first.text : '');
  const seated = isRecord(body) && body.lead === true;
  const line = `auto-attach: ${where} done (lead: ${seated})`;
  return plan.lead && !seated ? `${line}; CW_LEAD=1 but another live agent holds the seat` : line;
}

export interface AutoAttacher {
  /** The session is open: attach, unless the last attach was too recent. Never throws. */
  run(): Promise<void>;
}

export function createAutoAttacher(deps: {
  plan: AutoAttachPlan | null;
  /** POSTs one request on the open session; the answer's text, or null. */
  call: (body: string) => Promise<string | null>;
  log: (line: string) => void;
  now: () => number;
}): AutoAttacher {
  let last = Number.NEGATIVE_INFINITY;
  let n = 0;
  return {
    async run() {
      const { plan } = deps;
      if (!plan) {
        deps.log('auto-attach: off (no CW_WORKSPACE_ID or agent name)');
        return;
      }
      if (deps.now() - last < MIN_GAP_MS) {
        deps.log(`auto-attach: skipped, the last attach was under ${MIN_GAP_MS / 1000}s ago`);
        return;
      }
      last = deps.now();
      n += 1;
      let answer: string | null = null;
      try {
        answer = await deps.call(JSON.stringify(autoAttachRequest(plan, n)));
      } catch {
        answer = null;
      }
      deps.log(autoAttachOutcome(plan, answer));
    },
  };
}
