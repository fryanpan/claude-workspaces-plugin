/**
 * How long a board's agents take to answer a spoken request: the time from
 * the server putting a `voice.request` on an agent's stream to that agent's
 * `answer_voice` for it, kept per board and per answering agent. A typed
 * lead-chat message is a `voice.request` too and is counted with the spoken
 * ones: both are a person waiting on the agent's answer.
 *
 * In memory only. It answers "how slow is the lead right now", which a
 * restart does not make wrong, and a file would be one more sidecar for a
 * number nobody replays. Bounded twice: the last `VOICE_LATENCY_KEEP` answers
 * per board and agent, and at most `PENDING_MAX` requests waiting for an
 * answer, the oldest dropped first and any older than `PENDING_TTL_MS`
 * forgotten.
 *
 * Read on `GET /api/voice/latency` (`routes/voice-latency.ts`), loopback only.
 */
import { tracked } from './held-sizes.ts';

/** Answers kept per board and agent; the median and p90 are over these. */
export const VOICE_LATENCY_KEEP = 50;
/** Requests waiting for an answer, across every board. */
export const PENDING_MAX = 1000;
/** A request unanswered this long is forgotten: the lead's wait is 30 min. */
export const PENDING_TTL_MS = 30 * 60_000;

export interface VoiceLatencyRow {
  workspaceId: string;
  /** The agent that answered. */
  agentId: string;
  /** How many answers the figures are over, at most `VOICE_LATENCY_KEEP`. */
  count: number;
  medianMs: number;
  p90Ms: number;
  /** The newest answer's time, in ms. */
  lastMs: number;
  /** When the newest answer came, epoch ms. */
  lastAt: number;
}

/** Nearest-rank percentile of an ascending list; `p` in (0, 1]. */
export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.max(1, Math.ceil(p * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1] ?? 0;
}

export class VoiceLatency {
  /** `workspaceId \0 queueId` → when it was put on an agent's stream. */
  private readonly pending = tracked('voice-latency.pending', new Map<string, number>());
  /** `workspaceId \0 agentId` → answer times in ms, oldest first. */
  private readonly samples = tracked(
    'voice-latency.samples',
    new Map<string, { ms: number[]; lastAt: number }>(),
  );

  constructor(private readonly now: () => number = Date.now) {}

  /** A request went out on an agent's stream. The first emit counts: a
   *  re-offer of the same row is the same request, still waiting. */
  emitted(workspaceId: string, queueId: string): void {
    const key = `${workspaceId}\0${queueId}`;
    if (this.pending.has(key)) return;
    this.prune();
    this.pending.set(key, this.now());
    while (this.pending.size > PENDING_MAX) {
      const oldest = this.pending.keys().next().value;
      if (oldest === undefined) break;
      this.pending.delete(oldest);
    }
  }

  /** `agentId` answered `queueId`: its time, or undefined for a request this
   *  process never saw go out (before a restart, or never emitted live). */
  answered(workspaceId: string, queueId: string, agentId: string): number | undefined {
    const key = `${workspaceId}\0${queueId}`;
    const at = this.pending.get(key);
    if (at === undefined) return undefined;
    this.pending.delete(key);
    const now = this.now();
    // Forgotten whether or not an emit since has pruned it.
    if (now - at > PENDING_TTL_MS) return undefined;
    const ms = Math.max(0, now - at);
    const k = `${workspaceId}\0${agentId}`;
    const row = this.samples.get(k) ?? { ms: [], lastAt: now };
    row.ms.push(ms);
    if (row.ms.length > VOICE_LATENCY_KEEP) row.ms.splice(0, row.ms.length - VOICE_LATENCY_KEEP);
    row.lastAt = now;
    this.samples.set(k, row);
    return ms;
  }

  /** `queueId` was settled with nothing said (`answer_voice` with
   *  `silent: true`): no longer waiting, and not counted. The record is the
   *  wait for an answer a person hears; a fragment let pass is not one. */
  settledSilently(workspaceId: string, queueId: string): void {
    this.pending.delete(`${workspaceId}\0${queueId}`);
  }

  /** One row per board and answering agent, slowest median first. */
  read(): VoiceLatencyRow[] {
    const rows: VoiceLatencyRow[] = [];
    for (const [k, row] of this.samples) {
      const [workspaceId = '', agentId = ''] = k.split('\0');
      const sorted = [...row.ms].sort((a, b) => a - b);
      rows.push({
        workspaceId,
        agentId,
        count: sorted.length,
        medianMs: percentile(sorted, 0.5),
        p90Ms: percentile(sorted, 0.9),
        lastMs: row.ms.at(-1) ?? 0,
        lastAt: row.lastAt,
      });
    }
    return rows.sort((a, b) => b.medianMs - a.medianMs);
  }

  private prune(): void {
    const cutoff = this.now() - PENDING_TTL_MS;
    for (const [k, at] of this.pending) {
      if (at >= cutoff) break;
      this.pending.delete(k);
    }
  }
}
