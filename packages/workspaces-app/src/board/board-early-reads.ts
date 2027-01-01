/**
 * The three answers the board's page asked for before this bundle arrived:
 * who is reading, the board's record, and the board doc's bytes.
 *
 * The script that asks is in the page's head (`server/src/board-first-reads.ts`)
 * and leaves its promises on one global. Each settles to null when its read
 * failed, and the boot then asks again the way it always did, so a page
 * without the script, or one whose reads all failed, boots as before.
 *
 * The board doc's bytes seed the page's doc through `early-copy.ts`, which the
 * doc page shares.
 */
import type { EarlyBytes } from '../early-copy.ts';

export interface EarlyReads extends EarlyBytes {
  session: Promise<unknown>;
  record: Promise<unknown>;
}

/** Where the page's script leaves them (`EARLY_READS_GLOBAL` on the server). */
type EarlyWindow = { __cwEarly?: EarlyReads | undefined };

/** The page's early reads, once: a second boot asks for its own. */
export function takeEarlyReads(win: object): EarlyReads | null {
  const w = win as EarlyWindow;
  const early = w.__cwEarly ?? null;
  w.__cwEarly = undefined;
  return early;
}

/** `early`'s answer, or the ordinary read when there is none. */
export async function earlyOr<T>(
  early: Promise<unknown> | undefined,
  read: () => Promise<T>,
): Promise<T> {
  const got = early ? await early.catch(() => null) : null;
  return got ? (got as T) : read();
}
