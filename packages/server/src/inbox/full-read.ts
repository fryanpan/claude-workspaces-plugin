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
 * before gave, to the page that gives none, and every row open at that last
 * page must have been on one of them: a row taken off the list meanwhile moves
 * the rest up, past the reader. The last page may be read again, as a retry
 * does, and its new answer is the one to follow. A page at any other offset
 * neither counts nor breaks the chain, and ten minutes without the next page
 * ends it.
 *
 * Kept in memory: after a restart the reader reads again.
 */
import { tracked } from '../held-sizes.ts';
import { pacificDay, pacificInstant } from './due.ts';

/** How long a full read stands behind an order. */
const FRESH_MS = 30 * 60_000;
/** A chain whose next page does not come within this is abandoned. */
const ABANDONED_MS = 10 * 60_000;
/** The Pacific hours a full recheck falls due at. */
const RECHECK_HOURS = [7, 13] as const;

export const ORDER_NOT_USED =
  'Order not used: the server has no full read from you in the last 30 minutes. Read every page with read_inbox_rows from offset 0 until there is no nextOffset, then post the order on its own.';

export const READ_AGAIN =
  'This does not count as a full read: the list changed while you read it, and a row now open was on none of your pages. Read every page again from offset 0.';

/** One page as the agent was given it. */
export interface PageRead {
  offset: number;
  nextOffset?: number | undefined;
  /** The `dedupeKey`s on the page. */
  shown: readonly string[];
  /** The `dedupeKey`s of every row open when it was read. */
  open: readonly string[];
}

interface AgentReads {
  /** The page last read and when, the page the chain waits for, and every
   *  row it has shown. */
  chain?: { last: number; next: number; at: number; shown: ReadonlySet<string> };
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
  private readonly byAgent = tracked('inbox/full-read.byAgent', new Map<string, AgentReads>());

  constructor(private readonly now: () => number = Date.now) {}

  /** Record a page. `restart` when it ends a chain that missed an open row. */
  page(agentId: string, read: PageRead): 'restart' | undefined {
    const { offset, nextOffset, open } = read;
    const at = this.now();
    const { chain, finishedAt } = this.byAgent.get(agentId) ?? {};
    const follows =
      chain !== undefined &&
      (offset === chain.next || offset === chain.last) &&
      at - chain.at < ABANDONED_MS;
    if (offset !== 0 && !follows) return undefined;
    const shown = new Set([...(offset === 0 ? [] : (chain?.shown ?? [])), ...read.shown]);
    const before = finishedAt === undefined ? {} : { finishedAt };
    if (nextOffset !== undefined) {
      this.byAgent.set(agentId, {
        ...before,
        chain: { last: offset, next: nextOffset, at, shown },
      });
      return undefined;
    }
    const whole = open.every((key) => shown.has(key));
    this.byAgent.set(agentId, whole ? { finishedAt: at } : before);
    return whole ? undefined : 'restart';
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
    return `Full recheck due: the server has no full read from you since ${clock} Pacific. Read every page with read_inbox_rows from offset 0 until there is no nextOffset, judge every open row again, then post the order on its own.`;
  }
}
