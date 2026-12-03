/**
 * ── The broker: agents act on Gmail and Calendar without the credential ──
 *
 *   POST /broker/call              an agent's call: `{ agentId, verb, args }`.
 *                                  Loopback only, and the agent's own token
 *                                  always (`authorizeAgentCaller`).
 *   GET  /broker/policies          every verb's policy, and any that failed
 *                                  their signature. A process on this
 *                                  machine only.
 *   PUT  /broker/policies/:verb    the owner sets one verb's policy, from
 *                                  their own signed-in page only
 *                                  (`owner-page-gate.ts`).
 *
 * Owner-level, not under a board: a share or collab visitor is refused
 * before anything is read. The PUT is the only route that changes a policy,
 * and no MCP verb calls it. A call body naming anything but the three keys
 * is refused, so a call cannot carry a policy in.
 */
import { isValidAgentId } from '../agent-watches.ts';
import type { AgentCallerVerdict } from '../auth/agent-token.ts';
import type { Broker } from '../broker/broker.ts';
import { BROKER_VERBS, isBrokerVerb } from '../broker/catalog.ts';
import type { BrokerPolicyStore } from '../broker/policy-store.ts';
import { parsePolicy } from '../broker/policy.ts';
import type { BrokerCallBody } from './broker-contract.ts';
import { readCapped } from './doc-assets.ts';
import { type OwnerPageRequest, refuseNonOwnerPage } from './owner-page-gate.ts';
import { sent } from './route-contract.ts';

export interface BrokerRoutesContext {
  broker: Broker;
  policies: BrokerPolicyStore;
  /** The owner's email, recorded as who set a policy. */
  ownerLabel: () => string;
  refuseNonLocal: (req: Request) => Extract<AgentCallerVerdict, { ok: false }> | null;
  authorizeAgent: (req: Request, agentId: string) => AgentCallerVerdict;
  j: (status: number, body: unknown) => Response;
}

export interface BrokerRouteRequest extends OwnerPageRequest {
  pathname: string;
}

const CALL_KEYS = new Set<string>(['agentId', 'verb', 'args'] satisfies Array<
  keyof BrokerCallBody
>);
const MAX_CALL_BYTES = 128_000;
const MAX_POLICY_BYTES = 32_000;
const POLICY_PATH = /^\/broker\/policies\/([a-z_.]{1,64})$/;

const TOO_LARGE = Symbol('too-large');

/** The JSON object a body holds, null when it holds none, or `TOO_LARGE`
 *  once more than `cap` bytes arrived. The bytes are counted as they are
 *  read, so a chunked body with no Content-Length is held to the cap too. */
async function readBody(
  req: Request,
  cap: number,
): Promise<Record<string, unknown> | null | typeof TOO_LARGE> {
  const length = Number(req.headers.get('content-length') ?? '0');
  if (!Number.isFinite(length) || length > cap) return TOO_LARGE;
  const bytes = await readCapped(req, cap);
  if (bytes === null) return TOO_LARGE;
  try {
    const v: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function handleCall(ctx: BrokerRoutesContext, rq: BrokerRouteRequest): Promise<Response> {
  const { j } = ctx;
  const { req } = rq;
  const notLocal = ctx.refuseNonLocal(req);
  if (notLocal) return j(notLocal.status, notLocal.body);
  const raw = await readBody(req, MAX_CALL_BYTES);
  if (raw === TOO_LARGE) return j(413, { error: 'too-large' });
  const body = sent<BrokerCallBody>(raw);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return j(400, { error: 'body must be a JSON object' });
  }
  const agentId = typeof body.agentId === 'string' ? body.agentId : '';
  if (!isValidAgentId(agentId)) return j(400, { error: 'agentId required' });
  const allowed = ctx.authorizeAgent(req, agentId);
  if (!allowed.ok) return j(allowed.status, allowed.body);
  if (Object.keys(body).some((k) => !CALL_KEYS.has(k))) {
    return j(400, { error: 'unknown field', message: 'A call takes agentId, verb and args.' });
  }
  const answer = await ctx.broker.call(agentId, body.verb, body.args ?? {});
  return j(answer.status, answer.body);
}

function readPolicies(ctx: BrokerRoutesContext, rq: BrokerRouteRequest): Response {
  const { j } = ctx;
  const notLocal = ctx.refuseNonLocal(rq.req);
  if (notLocal) return j(notLocal.status, notLocal.body);
  const { policies, tampered } = ctx.policies.read();
  return j(200, { verbs: BROKER_VERBS, policies, tampered });
}

async function writePolicy(
  ctx: BrokerRoutesContext,
  rq: BrokerRouteRequest,
  verb: string,
): Promise<Response> {
  const { j } = ctx;
  const denied = refuseNonOwnerPage(j, rq, "change a broker verb's policy");
  if (denied) return denied;
  if (!isBrokerVerb(verb)) return j(404, { error: 'unknown-verb' });
  const raw = await readBody(rq.req, MAX_POLICY_BYTES);
  if (raw === TOO_LARGE) return j(413, { error: 'too-large' });
  const parsed = parsePolicy(verb, raw);
  if (!parsed.ok) return j(400, { error: 'policy', message: parsed.reason });
  const stored = ctx.policies.set(verb, parsed.policy, ctx.ownerLabel());
  return j(200, { verb, ...stored });
}

export async function handleBrokerRoutes(
  ctx: BrokerRoutesContext,
  rq: BrokerRouteRequest,
): Promise<Response | undefined> {
  const { pathname, req } = rq;
  if (!pathname.startsWith('/broker/')) return undefined;
  const { j } = ctx;
  if (rq.visitor) return j(403, { error: 'not available to share visitors' });
  if (pathname === '/broker/call') {
    return req.method === 'POST' ? handleCall(ctx, rq) : j(405, { error: 'method not allowed' });
  }
  if (pathname === '/broker/policies') {
    return req.method === 'GET' ? readPolicies(ctx, rq) : j(405, { error: 'method not allowed' });
  }
  const m = pathname.match(POLICY_PATH);
  if (!m) return j(404, { error: 'not-found' });
  if (req.method !== 'PUT') return j(405, { error: 'method not allowed' });
  return writePolicy(ctx, rq, m[1] ?? '');
}
