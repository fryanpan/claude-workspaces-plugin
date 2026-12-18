/**
 * The board-and-stream fixtures the two doc-activity stall suites share.
 *
 * `doc-activity-stall.test.ts` asks whether editing a row's linked doc counts
 * as the row moving; `doc-thread-activity-stall.test.ts` asks the same of the
 * doc's DISCUSSION. Both stand up a real server on an ephemeral port, hold the
 * workspace stream open as an attached lead, and read the stall wake off it,
 * so the frame reader and the quiet window belong to neither file alone.
 *
 * `listenFrames` collects frames rather than draining them, which is what
 * separates it from `agent-stream.ts`: these suites assert on what the wake
 * SAID, not merely that a subscriber existed.
 *
 * All fixtures are synthetic — invented names in the jordan@partner.example
 * register. The repo is public.
 */

export { type Frame, listenFrames, waitForFrames } from './sse-frames.ts';

export const PERSON = { id: 'known-jordan', name: 'Jordan', kind: 'person' };
export const LEAD = { id: 'agent-cartographer', name: 'Cartographer', kind: 'agent' };
export const BUILDER = { id: 'agent-millwright', name: 'Millwright', kind: 'agent' };

/**
 * Rows must out-quiet this window before a doc edit can matter.
 *
 * TWO windows ride on it, so the waits below are `2 * QUIET_MS`: the gate
 * makes a row a finding at one, and the wake spends no turn while every task
 * it would name moved inside the moved-within window, which the wiring derives
 * as twice this (`stall-frame-news.ts`). It was halved from 250ms when that
 * second window arrived, so the wall-clock wait per case is what it always
 * was and the margin over the gate's own window is wider than before.
 */
export const QUIET_MS = 150;

export const settle = (ms = 60): Promise<unknown> => new Promise((r) => setTimeout(r, ms));
