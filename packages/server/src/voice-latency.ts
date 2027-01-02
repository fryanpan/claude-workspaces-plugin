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
 * A first reply (`answer_voice` with `more`) is timed apart from the result
 * it promises: `first` is the wait for any words at all, and the other
 * figures stay the wait for the result.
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

/** The wait for the first words a person heard. An answer with no first
 *  reply before it is its own first words. */
export interface FirstReplyLatency {
  count: number;
  /** How many of `count` came ahead of the result, as a first reply. */
  early: number;
  medianMs: number;
  p90Ms: number;
  lastMs: number;
}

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
  first: FirstReplyLatency;
}

interface Pending {
  /** When it was put on an agent's stream. */
  at: number;
  /** `at`, or its latest first reply: what the window runs from. */
  seen: number;
  /** Its first words are counted. */
  heard: boolean;
}

interface Samples {
  /** Request to result, oldest first. */
  ms: number[];
  lastAt: number;
  first: Array<{ ms: number; early: boolean }>;
}

/** Add `x`, keeping the last `VOICE_LATENCY_KEEP`. */
function keep<T>(list: T[], x: T): void {
  list.push(x);
  if (list.length > VOICE_LATENCY_KEEP) list.splice(0, list.length - VOICE_LATENCY_KEEP);
}

/** Nearest-rank percentile of an ascending list; `p` in (0, 1]. */
export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.max(1, Math.ceil(p * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1] ?? 0;
}

export class VoiceLatency {
  /** `workspaceId \0 queueId` → its request, in the order last seen. */
  private readonly pending = tracked('voice-latency.pending', new Map<string, Pending>());
  /** `workspaceId \0 agentId` → its answers' times. */
  private readonly samples = tracked('voice-latency.samples', new Map<string, Samples>());

  constructor(private readonly now: () => number = Date.now) {}

  /** A request went out on an agent's stream. The first emit counts: a
   *  re-offer of the same row is the same request, still waiting. */
  emitted(workspaceId: string, queueId: string): void {
    const key = `${workspaceId}\0${queueId}`;
    if (this.pending.has(key)) return;
    this.prune();
    const now = this.now();
    this.pending.set(key, { at: now, seen: now, heard: false });
    while (this.pending.size > PENDING_MAX) {
      const oldest = this.pending.keys().next().value;
      if (oldest === undefined) break;
      this.pending.delete(oldest);
    }
  }

  /** `agentId` answered `queueId`: its time, or undefined for a request this
   *  process never saw go out (before a restart, or never emitted live). */
  answered(workspaceId: string, queueId: string, agentId: string): number | undefined {
    const p = this.take(workspaceId, queueId);
    if (!p) return undefined;
    const now = this.now();
    const ms = Math.max(0, now - p.at);
    const row = this.row(workspaceId, agentId);
    if (!p.heard) keep(row.first, { ms, early: false });
    keep(row.ms, ms);
    row.lastAt = now;
    return ms;
  }

  /** `agentId` said a first reply to `queueId`, and its result follows: the
   *  time to it, or undefined for one that is not the request's first, or for
   *  a request `answered` would not count either. */
  firstReply(workspaceId: string, queueId: string, agentId: string): number | undefined {
    const p = this.take(workspaceId, queueId);
    if (!p) return undefined;
    const now = this.now();
    // Set again at the end, so `pending` stays in the order last seen.
    this.pending.set(`${workspaceId}\0${queueId}`, { at: p.at, seen: now, heard: true });
    if (p.heard) return undefined;
    const ms = Math.max(0, now - p.at);
    keep(this.row(workspaceId, agentId).first, { ms, early: true });
    return ms;
  }

  /** The request, no longer pending; undefined for one never seen or already
   *  forgotten, whether or not an emit since has pruned it. */
  private take(workspaceId: string, queueId: string): Pending | undefined {
    const key = `${workspaceId}\0${queueId}`;
    const p = this.pending.get(key);
    this.pending.delete(key);
    return p && this.now() - p.seen <= PENDING_TTL_MS ? p : undefined;
  }

  private row(workspaceId: string, agentId: string): Samples {
    const k = `${workspaceId}\0${agentId}`;
    const row = this.samples.get(k) ?? { ms: [], lastAt: 0, first: [] };
    this.samples.set(k, row);
    return row;
  }

  /** `queueId` was settled with nothing said (`answer_voice` with
   *  `silent: true`): no longer waiting, and not counted. The record is the
   *  wait for an answer a person hears; a fragment let pass is not one. */
  settledSilently(workspaceId: string, queueId: string): void {
    this.pending.delete(`${workspaceId}\0${queueId}`);
  }

  /** One row per board and answering agent, slowest median first. An agent
   *  has a row from its first result on. */
  read(): VoiceLatencyRow[] {
    const rows: VoiceLatencyRow[] = [];
    for (const [k, row] of this.samples) {
      if (row.ms.length === 0) continue;
      const [workspaceId = '', agentId = ''] = k.split('\0');
      const sorted = [...row.ms].sort((a, b) => a - b);
      const first = row.first.map((f) => f.ms).sort((a, b) => a - b);
      rows.push({
        workspaceId,
        agentId,
        count: sorted.length,
        medianMs: percentile(sorted, 0.5),
        p90Ms: percentile(sorted, 0.9),
        lastMs: row.ms.at(-1) ?? 0,
        lastAt: row.lastAt,
        first: {
          count: first.length,
          early: row.first.filter((f) => f.early).length,
          medianMs: percentile(first, 0.5),
          p90Ms: percentile(first, 0.9),
          lastMs: row.first.at(-1)?.ms ?? 0,
        },
      });
    }
    return rows.sort((a, b) => b.medianMs - a.medianMs);
  }

  private prune(): void {
    const cutoff = this.now() - PENDING_TTL_MS;
    for (const [k, p] of this.pending) {
      if (p.seen >= cutoff) break;
      this.pending.delete(k);
    }
  }
}
