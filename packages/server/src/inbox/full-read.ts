/**
 * Whether the inbox reader has read its whole list, and when it must again.
 *
 * The reader is told to read every page of its list before it orders it, and
 * it once posted orders without reading at all. So the server watches its
 * reads: an order is used only within thirty minutes of a full read, and a
 * full recheck is due from 07:00 and from 13:00 Pacific until the next one
 * finishes.
 *
 * A full read is the pages chained from offset 0, each at the offset the one
 * before gave, to the page that gives none. The last page may be read again,
 * as a retry does, and its new answer is the one to follow. A page at any
 * other offset neither counts nor breaks the chain, and ten minutes without
 * the next page ends it.
 *
 * Kept in memory: after a restart the reader reads again.
 */
import { pacificDay, pacificInstant } from './due.ts';

/** How long a full read stands behind an order. */
const FRESH_MS = 30 * 60_000;
/** A chain whose next page does not come within this is abandoned. */
const ABANDONED_MS = 10 * 60_000;
/** The Pacific hours a full recheck falls due at. */
const RECHECK_HOURS = [7, 13] as const;

export const ORDER_NOT_USED =
  'Your order was not used, and your last order was left as it was: the server has no full read of the list by you in the last 30 minutes. Everything else in this post was handled as usual. Call read_inbox_rows without offset, then with each nextOffset it gives until an answer has none. Then check your order against what you read and post it again on its own, without the rows, dismiss or run of this post.';

interface AgentReads {
  /** The page last read and when, and the page the chain waits for. */
  chain?: { last: number; next: number; at: number };
  finishedAt?: number;
}

/** The latest 07:00 or 13:00 Pacific at or before `now`. */
function lastRecheck(now: number): { at: number; hour: number } {
  const today = pacificDay(now);
  const past = [today - 1, today]
    .flatMap((day) => RECHECK_HOURS.map((hour) => ({ at: pacificInstant(day, hour), hour })))
    .filter((r) => r.at <= now);
  // Yesterday's two are always past.
  return past[past.length - 1] as { at: number; hour: number };
}

export class FullReads {
  private readonly byAgent = new Map<string, AgentReads>();

  constructor(private readonly now: () => number = Date.now) {}

  /** The agent was given the page at `offset`, and told the next is at
   *  `nextOffset`, or that there is none. */
  page(agentId: string, offset: number, nextOffset: number | undefined): void {
    const at = this.now();
    const reads = this.byAgent.get(agentId) ?? {};
    const { chain } = reads;
    const follows =
      chain !== undefined &&
      (offset === chain.next || offset === chain.last) &&
      at - chain.at < ABANDONED_MS;
    if (offset !== 0 && !follows) return;
    this.byAgent.set(
      agentId,
      nextOffset === undefined
        ? { finishedAt: at }
        : { ...reads, chain: { last: offset, next: nextOffset, at } },
    );
  }

  /** Whether the agent finished a full read in the last thirty minutes. */
  isFresh(agentId: string): boolean {
    const finishedAt = this.byAgent.get(agentId)?.finishedAt;
    return finishedAt !== undefined && this.now() - finishedAt <= FRESH_MS;
  }

  /** What to tell the agent when a full recheck is due, or undefined. */
  recheckDue(agentId: string): string | undefined {
    const { at, hour } = lastRecheck(this.now());
    const finishedAt = this.byAgent.get(agentId)?.finishedAt;
    if (finishedAt !== undefined && finishedAt >= at) return undefined;
    const clock = `${String(hour).padStart(2, '0')}:00`;
    return `A full recheck is due: the server has no full read of the list by you since ${clock} Pacific. Call read_inbox_rows without offset, then with each nextOffset it gives until an answer has none, judge every open row again, and post a new order.`;
  }
}
