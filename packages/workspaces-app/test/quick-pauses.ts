/**
 * Shorter silences for a driver that speaks a whole turn at once and waits for
 * the lead to hear it. At the real 2.5s, the voice drivers together stood
 * still for about two minutes a run. `board-timings.test.ts` and
 * `spoken-tap-endpoint.test.ts` in the server's tests hold the real values.
 *
 * Not for a driver that stops in mid-sentence and goes on, or whose words
 * have to stay on the screen: there the length of the silence matters.
 */
import type { ServerOptions } from '../../server/src/server-options.ts';

type Pauses = NonNullable<ServerOptions['spokenPauses']>;

export const quickPauses = (): Pauses => ({
  tap: { finishedMs: 300, unfinishedMs: 600 },
  agent: { finishedMs: 300, unfinishedMs: 600 },
});
