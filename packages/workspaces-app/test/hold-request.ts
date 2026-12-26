/**
 * Holds a page's requests back until the driver says so, for a case about what
 * a reader sees while an answer is on its way. The driver decides the order of
 * events, so the case reads the same on a fast machine and a slow one.
 */
import type { Cdp } from '../../../scripts/headless-chrome.ts';

export interface HeldRequests {
  /** How many requests are waiting. */
  waiting(): number;
  /** Let them all go, and hold nothing more. */
  release(): Promise<void>;
}

/** `urlPattern` is CDP's: `*` matches any run of characters. */
export async function holdRequests(cdp: Cdp, urlPattern: string): Promise<HeldRequests> {
  const paused: string[] = [];
  let holding = true;
  const send = (requestId: string) => cdp.send('Fetch.continueRequest', { requestId });
  cdp.on('Fetch.requestPaused', (p) => {
    if (holding) paused.push(String(p.requestId));
    else void send(String(p.requestId)).catch(() => {});
  });
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern }] });
  return {
    waiting: () => paused.length,
    release: async () => {
      holding = false;
      // One the page gave up on meanwhile is no longer there to continue.
      for (const id of paused.splice(0)) await send(id).catch(() => {});
      await cdp.send('Fetch.disable');
    },
  };
}
