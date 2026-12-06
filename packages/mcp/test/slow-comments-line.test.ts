/** The wording of the slow-comment wake (`slow-comments-line.ts`). */
import { describe, expect, it } from 'vitest';
import { minutesSeconds, slowCommentsLine } from '../src/slow-comments-line.ts';

const FRAME = {
  medianMs: 185_000,
  measured: 10,
  slowCount: 3,
  thresholdMs: 120_000,
  threads: [
    {
      docId: 'd-tides',
      threadId: 't-1',
      title: 'Riverbend tide table',
      ms: 600_000,
      limitMs: 120_000,
    },
    { docId: 'd-tides', threadId: 't-2', ms: 1_500_000, limitMs: 1_200_000 },
    { docId: 'd-tides', threadId: 't-3', ms: 130_000, limitMs: 120_000, waiting: true },
  ],
};

describe('slowCommentsLine', () => {
  it('names each slow thread with its time, and asks for the cause to be fixed', () => {
    const line = slowCommentsLine(FRAME);
    expect(line.startsWith('[workspace.slow_comments]')).toBe(true);
    expect(line).toContain('"Riverbend tide table" (d-tides) thread t-1: 10m 00s;');
    expect(line).toContain('thread t-2: 25m 00s against its estimate of 20m 00s');
    expect(line).toContain('d-tides thread t-3: still not done after 2m 10s');
    expect(line).toContain('of the 10 most recent, 3 went over 2m 00s');
    expect(line).toContain('median 3m 05s');
    expect(line).toContain('fix the cause');
  });

  it('keeps a title with a newline or a quote on one escaped line', () => {
    const line = slowCommentsLine({
      ...FRAME,
      threads: [{ docId: 'd', threadId: 't', title: 'Saltmarsh\n"draft"', ms: 200_000 }],
    });
    expect(line).not.toContain('\n');
    expect(line).toContain('"Saltmarsh \\"draft\\"" (d)');
  });

  it('formats short and long times', () => {
    expect(minutesSeconds(45_000)).toBe('45s');
    expect(minutesSeconds(121_000)).toBe('2m 01s');
  });
});
