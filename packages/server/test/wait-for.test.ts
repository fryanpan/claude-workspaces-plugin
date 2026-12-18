import { describe, expect, it, spyOn } from 'bun:test';
import { waitFor } from './wait-for.ts';

/**
 * The gaps `waitFor` asked for between its probes, oldest first. Only the one
 * timer set straight after a probe is counted: servers that earlier files
 * started in this process may set their own at any moment.
 */
async function gapsOver(probes: number, interval?: number): Promise<number[]> {
  const gaps: number[] = [];
  let due = false;
  const note = (ms: number) => {
    if (due) gaps.push(ms);
    due = false;
  };
  const realTimeout = globalThis.setTimeout;
  const immediate = spyOn(globalThis, 'setImmediate').mockImplementation(((fn: () => void) => {
    note(0);
    return realTimeout(fn, 0);
  }) as unknown as typeof setImmediate);
  const timeout = spyOn(globalThis, 'setTimeout').mockImplementation(((
    fn: () => void,
    ms: number,
  ) => {
    if (!due) return realTimeout(fn, ms);
    note(ms);
    return realTimeout(fn, 0);
  }) as unknown as typeof setTimeout);
  try {
    let seen = 0;
    const probe = () => {
      due = true;
      return ++seen > probes;
    };
    await waitFor(probe, interval === undefined ? {} : { interval });
  } finally {
    immediate.mockRestore();
    timeout.mockRestore();
  }
  return gaps;
}

describe('waitFor', () => {
  it('returns the first value that holds without waiting for anything', async () => {
    expect(await gapsOver(0)).toEqual([]);
    expect(await waitFor(() => 'Harborlight')).toBe('Harborlight');
  });

  it('retries at once, then after 1, 2, 4, 8 and at most 16ms', async () => {
    expect(await gapsOver(8)).toEqual([0, 1, 2, 4, 8, 16, 16, 16]);
  });

  it('keeps a gap the caller set', async () => {
    expect(await gapsOver(3, 25)).toEqual([25, 25, 25]);
  });

  it('gives up with the budget, the label and the last value it saw', async () => {
    await expect(
      waitFor(() => null, { timeout: 5, describe: 'the Riverbend frame' }),
    ).rejects.toThrow(
      'waitFor timed out after 5ms waiting for the Riverbend frame — last value: null',
    );
  });

  it('reports a probe that kept throwing by its error', async () => {
    await expect(
      waitFor(
        () => {
          throw new Error('no such board');
        },
        { timeout: 5 },
      ),
    ).rejects.toThrow(
      'waitFor timed out after 5ms waiting for condition — last error: no such board',
    );
  });
});
