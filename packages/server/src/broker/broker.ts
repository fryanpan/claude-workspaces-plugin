/**
 * One agent call through the broker: the checks, in order, and the one
 * service call.
 *
 *  1. the verb is one the broker carries (`catalog.ts`);
 *  2. its arguments parse;
 *  3. it has a policy that verified (`policy-store.ts`); none, or one that
 *     failed its signature, refuses;
 *  4. the arguments fall inside the policy (`policy.ts`);
 *  5. fewer than `perHour` calls for this verb reached the service in the
 *     last hour;
 *  6. the service's credential is in place.
 *
 * Only then does the transport call the service. Whatever comes back is
 * searched for every credential value the transport holds, and any found
 * is replaced, so a value cannot reach the agent even if a service echoed
 * it. Log lines name the agent, the verb and a fixed outcome word, and
 * nothing else.
 *
 * The hourly count is held in memory, so a server restart starts it again.
 * An agent cannot reset it by editing a file.
 */
import { trackedNested } from '../held-sizes.ts';
import { type BrokerVerb, isBrokerVerb, parseArgs, serviceOf } from './catalog.ts';
import type { BrokerTransport } from './google.ts';
import type { BrokerPolicyStore } from './policy-store.ts';
import { checkPolicy } from './policy.ts';

const HOUR = 3_600_000;
export const REDACTED = '[credential]';

export interface BrokerAnswer {
  status: number;
  body: Record<string, unknown>;
}

export interface BrokerDeps {
  policies: BrokerPolicyStore;
  transport: BrokerTransport;
  now?: () => number;
  log?: (line: string) => void;
}

/** `value` with every occurrence of each secret replaced. Secrets shorter
 *  than eight characters are not searched for: they are not credentials,
 *  and replacing them would mangle ordinary words. */
export function redact(value: unknown, secrets: readonly string[]): unknown {
  const live = secrets.filter((s) => s.length >= 8);
  if (!live.length) return value;
  const scrub = (v: unknown): unknown => {
    if (typeof v === 'string') return live.reduce((s, x) => s.split(x).join(REDACTED), v);
    if (Array.isArray(v)) return v.map(scrub);
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [scrub(k) as string, scrub(x)]));
    }
    return v;
  };
  return scrub(value);
}

/** Who is calling: the agent, and the board of a walled lead's socket
 *  session, or null for an agent on this machine with its own `at1`. */
export interface BrokerCaller {
  agentId: string;
  board: string | null;
}

export class Broker {
  /** Call times per verb and board: one board's calls never use up
   *  another's hour. Agents with their own `at1` share one count. */
  private readonly calls = trackedNested('broker/broker.calls', new Map<string, number[]>());

  constructor(private readonly deps: BrokerDeps) {}

  private log(agentId: string, verb: string, outcome: string): void {
    (this.deps.log ?? ((l: string) => console.log(l)))(`[broker] ${agentId} ${verb}: ${outcome}`);
  }

  private recent(verb: BrokerVerb, board: string | null, now: number): number[] {
    const key = `${verb}\u0000${board ?? ''}`;
    const kept = (this.calls.get(key) ?? []).filter((t) => now - t < HOUR);
    this.calls.set(key, kept);
    return kept;
  }

  async call(caller: BrokerCaller, verb: unknown, rawArgs: unknown): Promise<BrokerAnswer> {
    const { agentId } = caller;
    if (!isBrokerVerb(verb)) return { status: 404, body: { error: 'unknown-verb' } };
    const refuse = (status: number, error: string, message: string): BrokerAnswer => {
      this.log(agentId, verb, error);
      return { status, body: { error, message } };
    };
    const parsed = parseArgs(verb, rawArgs);
    if (!parsed.ok) return refuse(400, 'bad-args', parsed.reason);
    const stored = this.deps.policies.get(verb);
    if (!stored) {
      return refuse(403, 'no-policy', `${verb} has no policy. Only the owner can set one.`);
    }
    const verdict = checkPolicy(stored.policy, parsed.args, caller.board);
    if (!verdict.ok) return refuse(403, verdict.error, verdict.reason);
    const now = (this.deps.now ?? Date.now)();
    const recent = this.recent(verb, caller.board, now);
    if (recent.length >= stored.policy.perHour) {
      return refuse(
        429,
        'too-many-calls',
        `${verb} is limited to ${stored.policy.perHour} an hour${caller.board ? ' for this board' : ''}.`,
      );
    }
    const { transport } = this.deps;
    if (!transport.ready(serviceOf(verb))) {
      return refuse(503, 'not-set-up', `The owner has not connected ${serviceOf(verb)} yet.`);
    }
    recent.push(now);
    const outcome = await transport.perform(verdict.args);
    const secrets = transport.secrets();
    if (!outcome.ok) {
      this.log(agentId, verb, 'failed');
      return {
        status: 502,
        body: { error: 'service-failed', message: redact(outcome.error, secrets) },
      };
    }
    this.log(agentId, verb, 'done');
    return { status: 200, body: { ok: true, verb, result: redact(outcome.result, secrets) } };
  }
}
