/**
 * The delays a board and its open pages run on, beside the doc cadences in
 * `doc-store-timings.ts` and scaled by the same `CW_TEST_TIMING_SCALE`: how
 * long a save, a snapshot or a burst of changes gathers before it goes out.
 *
 * `createServer` passes these to the modules that own the timers, each of
 * which keeps the same number as its own default for anyone building it
 * directly. Unset, the variable changes nothing.
 *
 * Two are not scaled. The page nudge (`pageNudgeMs`) gathers the frames of
 * one refresh, whose later rows arrive when their docs persist: shorter than
 * that, one refresh sends two frames. The listening departure is left out
 * (`LISTENING_DEPARTURE_GRACE_MS`): it is set against the MCP child's
 * reconnect delay, which is in another process and is not scaled.
 */
import { scaleTimings } from './doc-store-timings.ts';

export type BoardTimings = {
  /** Board change → the tasks and attachments sidecars on disk. */
  taskSaveMs: number;
  /** Task or goal description edit → its snapshot on the row. */
  bodySnapshotMs: number;
  /** Burst of list changes → one frame on an open page (`page-nudges.ts`). */
  pageNudgeMs: number;
  /** Burst of board events → one frame on an open Home (`landing-changes.ts`). */
  landingMs: number;
  /** Quiet time that closes a burst on a watched folder (`folder-watch.ts`). */
  folderSettleMs: number;
  /** The longest a burst on a watched folder may gather. */
  folderMaxWaitMs: number;
  /** How often a watched folder is read where the runtime's own watch can fail. */
  folderPollMs: number;
  /** Thread change → the request for its summary (`summarize.ts`). */
  summaryMs: number;
};

export const DEFAULT_BOARD_TIMINGS: BoardTimings = {
  taskSaveMs: 200,
  bodySnapshotMs: 300,
  pageNudgeMs: 150,
  landingMs: 250,
  folderSettleMs: 150,
  folderMaxWaitMs: 500,
  folderPollMs: 1000,
  summaryMs: 3000,
};

/** Resolved once, at module load, as `DOC_STORE_TIMINGS` is. */
export const BOARD_TIMINGS: BoardTimings = {
  ...scaleTimings(DEFAULT_BOARD_TIMINGS, process.env.CW_TEST_TIMING_SCALE),
  pageNudgeMs: DEFAULT_BOARD_TIMINGS.pageNudgeMs,
};
