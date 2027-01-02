/**
 * `GET /api/voice/latency` — how long each board's agents take to answer a
 * spoken request: the median and p90, in ms, over the last answers per board
 * and agent, and apart from that the time to the first words (`first`)
 * (`voice-latency.ts`).
 *
 * Loopback only, behind the gates `GET /api/sentry` uses: a loopback peer
 * address, no `cf-ray` (never through the edge), not a browser page riding the
 * owner's session, and never a share visitor. It names every board on the
 * server and the agents on them, which is this machine's fact for this
 * machine's health check, not any one board's content.
 */
import { isLoopbackAddress } from '../middleware/host-guard.ts';
import { browserCannotOperateBody, isBrowserRequest } from '../middleware/write-gate.ts';
import { VOICE_LATENCY_KEEP, type VoiceLatency } from '../voice-latency.ts';
import { type RouteRow, rowHandlers } from './row-dispatch.ts';

export const VOICE_LATENCY_PATH = '/api/voice/latency';

export interface VoiceLatencyRoutesContext {
  voiceLatency: VoiceLatency;
  j: (status: number, body: unknown) => Response;
  /** The request's SOCKET address, never a header. */
  requestAddress: (req: Request) => string | undefined;
}

/** What only this request knows; `row` is the route-table row the router matched. */
interface VoiceLatencyRouteRequest {
  req: Request;
  row: RouteRow;
  visitor: unknown;
}

export function handleVoiceLatencyRoute(
  ctx: VoiceLatencyRoutesContext,
  r: VoiceLatencyRouteRequest,
): Response | null {
  return ROWS(ctx, r);
}

const ROWS = rowHandlers('voice-latency.ts', { [VOICE_LATENCY_PATH]: answerLatency });

function answerLatency(ctx: VoiceLatencyRoutesContext, r: VoiceLatencyRouteRequest): Response {
  const { j } = ctx;
  if (r.visitor) return j(403, { error: 'not available to share visitors' });
  if (!isLoopbackAddress(ctx.requestAddress(r.req))) {
    return j(403, { error: 'voice latency is read from this machine only (loopback)' });
  }
  if (r.req.headers.has('cf-ray')) {
    return j(403, { error: 'voice latency cannot be read through the edge (proxied request)' });
  }
  if (isBrowserRequest(r.req.headers)) return j(403, browserCannotOperateBody());
  if (r.req.method !== 'GET') return j(405, { error: 'method not allowed' });
  return j(200, { window: VOICE_LATENCY_KEEP, rows: ctx.voiceLatency.read() });
}
