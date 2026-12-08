/**
 * The ways the voice-burst driver plays four answers, and the gap between a
 * voice's chunks in each: `slow` outlasts the driver's 400ms answer gap.
 *
 * A module of its own so `lead-chat-voice-burst-ways.test.ts` can read the
 * list without running the driver, whose top level starts a run. Each way has
 * a test file, `lead-chat-voice-burst-<way>-browser.test.ts`; that test fails
 * for a way added here without one.
 */
export const CHUNK_GAP_MS = { quiet: 10, slow: 200, talking: 10 } as const;

export type BurstWay = keyof typeof CHUNK_GAP_MS;

/** Every way, from `CHUNK_GAP_MS` itself, so the list cannot leave one out. */
export const BURST_WAYS: readonly BurstWay[] = Object.keys(CHUNK_GAP_MS) as BurstWay[];

export const isBurstWay = (v: string | undefined): v is BurstWay =>
  (BURST_WAYS as readonly string[]).includes(v ?? '');
