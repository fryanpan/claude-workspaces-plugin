/** The wording of the slow-comment wake (`slow-comments-line.ts`). */
import { describe, expect, it } from 'vitest';
import { minutesSeconds, slowCommentsLine } from '../src/slow-comments-line.ts';

const FRAME = {
  medianMs: 185_000,
  measured: 5,
  slowCount: 3,
  thresholdMs: 120_000,
  threads: [
    { docId: 'd-tides', threadId: 't-1', title: 'Riverbend tide table', ms: 600_000 },
    { docId: 'd-tides', threadId: 't-2', title: 'Riverbend tide table', ms: 185_000 },
    { docId: 'd-tides', threadId: 't-3', ms: 130_000, waiting: true },
  ],
};

describe('slowCommentsLine', () => {
  it('names each slow thread with its time, and asks for the cause to be fixed', () => {
    const line = slowCommentsLine(FRAME);
    expect(line.startsWith('[workspace.slow_comments]')).toBe(true);
    expect(line).toContain('"Riverbend tide table" (d-tides) thread t-1: 10m 00s');
    expect(line).toContain('thread t-2: 3m 05s');
    expect(line).toContain('d-tides thread t-3: still not done after 2m 10s');
    expect(line).toContain('3 of 5 in the past hour');
    expect(line).toContain('median of the latest 5: 3m 05s');
    expect(line).toContain('fix the cause');
  });

  it('counts the threads the frame left out', () => {
    expect(slowCommentsLine({ ...FRAME, slowCount: 12 })).toContain('(and 9 more)');
    expect(slowCommentsLine(FRAME)).not.toContain('more)');
  });

  it('formats short and long times', () => {
    expect(minutesSeconds(45_000)).toBe('45s');
    expect(minutesSeconds(121_000)).toBe('2m 01s');
  });
});
