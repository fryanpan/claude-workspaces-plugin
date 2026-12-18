import { spyOn } from 'bun:test';

/**
 * A clock a test moves on by hand, for a window measured in the stamps a
 * server writes: a quiet window, a hold's age. `Date.now` keeps running and
 * `step` adds to it, for the whole process, so stamps and the pass that reads
 * them agree. Timers are not moved.
 *
 * Start it BEFORE `createServer`, which may keep hold of `Date.now`, and
 * `restore` it after the server has stopped.
 */
export function steppedClock(): { step: (ms: number) => void; restore: () => void } {
  const real = Date.now;
  let ahead = 0;
  const spy = spyOn(Date, 'now').mockImplementation(() => real() + ahead);
  return {
    step: (ms) => {
      ahead += ms;
    },
    restore: () => void spy.mockRestore(),
  };
}
