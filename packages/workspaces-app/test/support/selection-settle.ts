import { vi } from 'vitest';

/**
 * Tell the page its selection changed, and step over the pill's debounce.
 *
 * The pill reads the selection once `selectionchange` has been quiet for a
 * moment. The timers are faked for that moment only, so the debounce still has
 * to elapse for the pill to show, and no test waits it out on the real clock.
 */
export async function selectionSettled(): Promise<void> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    document.dispatchEvent(new Event('selectionchange'));
    await vi.advanceTimersByTimeAsync(160);
  } finally {
    vi.useRealTimers();
  }
  await new Promise((r) => setTimeout(r, 0));
}
