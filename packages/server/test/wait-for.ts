/**
 * Poll-until helpers for the server suite.
 *
 * A test that waits on a debounce, a flush or a socket round-trip should wait
 * for the OBSERVABLE, not for a duration. `await sleep(1100)` pays a full
 * second every run and still loses the race on a loaded machine; `await
 * waitFor(...)` returns the moment the condition holds and only spends the
 * budget when something is actually broken.
 *
 * See .claude/rules/testing-standards.md, standard 2.
 */

import { BOARD_TIMINGS } from '../src/board-timings.ts';
import { DOC_STORE_TIMINGS } from '../src/doc-store-timings.ts';

export type WaitOptions = {
  /**
   * Give up after this long. Only ever paid on failure, so it is generous —
   * but it MUST stay under bun's per-test timeout (5000ms unless the test
   * says otherwise), or the runner's clock wins the race to report.
   *
   * When both were 5000 the test died first and said `this test timed out
   * after 5000ms`, while the sentence naming what never happened arrived
   * separately as an `Unhandled error between tests` — charged to no test in
   * particular. Two CI failures read that way and both got re-run rather than
   * read. Under the budget the failure describes itself, on the test that
   * owns it. A wait that genuinely needs longer passes its own `timeout`; the
   * slowest healthy wait measured across the server suite is ~350ms.
   */
  timeout?: number;
  /**
   * A fixed gap between probes. Unset, the gaps grow from nothing to 16ms
   * (`pollGap`). Set one only where a probe writes something or reads
   * something large, and so must not run often.
   */
  interval?: number;
  /** Named in the timeout error, so a failure says what never happened. */
  describe?: string;
};

const DEFAULT_TIMEOUT_MS = 4000;

/**
 * The wait before retry `n` (the first retry is 0): at once, then 1, 2, 4, 8
 * and 16ms, and 16ms from there on. Most of what the suite waits for is one
 * loopback round trip away, so a first look 20ms later was mostly idle.
 */
export const pollGap = (n: number): number => (n === 0 ? 0 : Math.min(16, 2 ** (n - 1)));

/** Let the event loop run once, then wait `ms` when there is any to wait. */
const pause = (ms: number): Promise<void> =>
  new Promise((r) => (ms === 0 ? setImmediate(r) : setTimeout(r, ms)));

/**
 * Resolve as soon as `probe` returns a value that is neither `false`,
 * `undefined` nor `null`. Rejects with `describe` and the last seen value if
 * the budget runs out. A probe that throws is treated as "not yet" until the
 * budget runs out, at which point its error is reported.
 */
export async function waitFor<T>(
  probe: () => T | Promise<T>,
  options: WaitOptions = {},
): Promise<Exclude<NonNullable<T>, false>> {
  const timeout = options.timeout ?? DEFAULT_TIMEOUT_MS;
  const label = options.describe ?? 'condition';
  const deadline = Date.now() + timeout;
  let last: unknown;
  let lastError: unknown;
  for (let retry = 0; ; retry++) {
    try {
      const value = await probe();
      if (value !== false && value !== undefined && value !== null) {
        return value as Exclude<NonNullable<T>, false>;
      }
      last = value;
      lastError = undefined;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() >= deadline) {
      const detail = lastError
        ? `last error: ${lastError instanceof Error ? lastError.message : String(lastError)}`
        : `last value: ${JSON.stringify(last)}`;
      throw new Error(`waitFor timed out after ${timeout}ms waiting for ${label} — ${detail}`);
    }
    await pause(options.interval ?? pollGap(retry));
  }
}

/** Wait until `predicate` holds for the file's current UTF-8 contents, then return them. */
export async function waitForFile(
  path: string,
  predicate: (text: string) => boolean,
  options: WaitOptions = {},
): Promise<string> {
  const { readFileSync } = await import('node:fs');
  return waitFor(
    () => {
      const text = readFileSync(path, 'utf8');
      return predicate(text) ? text : false;
    },
    { describe: `${path} to satisfy the predicate`, ...options },
  );
}

/** Wait until the file's contents equal `want` exactly, then return them. */
export async function waitForFileToBe(
  path: string,
  want: string,
  options: WaitOptions = {},
): Promise<string> {
  return waitForFile(path, (text) => text === want, {
    describe: `${path} to equal ${JSON.stringify(want.slice(0, 60))}`,
    ...options,
  });
}

/**
 * Windows derived from the server's own cadences, for the waits that cannot
 * become a poll: the ones asserting that something NEVER happens, and the one
 * that has to land a write INSIDE a debounce window.
 *
 * They are derived rather than written as literals because the suite scales
 * every cadence down (see packages/server/test/timing.preload.ts). A literal
 * 1100 would be a 14x overshoot under the scale, and a literal 700 meant to
 * sit inside an 800ms window would sit far outside an 80ms one — turning the
 * race the test builds into no race at all.
 *
 * The multipliers are set so that at the DEFAULT cadences every one of these
 * returns at least the literal it replaced. Nothing lost margin in the
 * conversion; the scale is what makes them fast.
 */

/** Long enough that a doc → disk write-back would have fired. */
export const pastWriteBack = (): number => Math.ceil(DOC_STORE_TIMINGS.writeBackMs * 1.625);

/** Long enough that an external edit would have been polled, read and applied. */
export const pastExternalRead = (): number =>
  Math.ceil(
    (DOC_STORE_TIMINGS.filePollMs +
      DOC_STORE_TIMINGS.readDebounceMs +
      DOC_STORE_TIMINGS.writeBackMs) *
      1.75,
  );

/**
 * After the `.ydoc` persist has run but before the `.md` write-back does —
 * the gap a test needs to build "the server died with an edit still unflushed".
 * Midway between the two so neither side is close.
 */
export const afterPersist = (): number =>
  Math.round((DOC_STORE_TIMINGS.persistMs + DOC_STORE_TIMINGS.writeBackMs) / 2);

/** Late in the write-back window but before it fires — where a racing write must land. */
export const insideWriteBack = (): number => Math.round(DOC_STORE_TIMINGS.writeBackMs * 0.875);

/** Long enough that a task sidecar and a doc's `.ydoc` would both be on disk. */
export const pastSave = (): number =>
  Math.ceil(Math.max(BOARD_TIMINGS.taskSaveMs, DOC_STORE_TIMINGS.persistMs) * 2);

/** Long enough that a description's edit would have reached its row and been saved. */
export const pastBodySnapshot = (): number => BOARD_TIMINGS.bodySnapshotMs * 2 + pastSave();

/** Long enough that a page's list-is-stale frame would have gone out, after the
 *  save that can set one off. */
export const pastPageNudge = (): number =>
  DOC_STORE_TIMINGS.persistMs + BOARD_TIMINGS.pageNudgeMs * 2;

/**
 * Past one burst's whole journey on a watched folder: the tick that notices it
 * where the watch is a timer, the burst, the pass and the frame. The last 300ms
 * is for the pass's own reads, which no scale shortens.
 */
export const pastFolderBurst = (): number =>
  BOARD_TIMINGS.folderPollMs + BOARD_TIMINGS.folderMaxWaitMs + BOARD_TIMINGS.pageNudgeMs * 2 + 300;

/** Long enough that a thread's summary request would have gone out. */
export const pastSummary = (): number => Math.ceil(BOARD_TIMINGS.summaryMs * 1.25);

/** Long enough that the thread re-anchor sweep would have run. */
export const pastReanchor = (): number => Math.ceil(DOC_STORE_TIMINGS.reanchorMs * 2);

/** Well inside a whiteboard's settle window: a second stroke here restarts it. */
export const insideWhiteboardSettle = (): number =>
  Math.round(DOC_STORE_TIMINGS.whiteboardSettleMs * 0.15);

/** Long enough that a whiteboard's settle window has closed and its event fired. */
export const pastWhiteboardSettle = (): number =>
  Math.ceil(DOC_STORE_TIMINGS.whiteboardSettleMs * 2);
