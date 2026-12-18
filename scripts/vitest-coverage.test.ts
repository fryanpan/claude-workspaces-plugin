/** Which of V8's script reports a shared worker passes on. */
import { describe, expect, it } from 'vitest';
import { newlyCovered } from '../vitest.coverage.ts';

const script = (scriptId: string, ...counts: number[]) => ({
  scriptId,
  url: `file:///repo/${scriptId}.ts`,
  functions: counts.map((count) => ({ ranges: [{ count }] })),
});

describe('newlyCovered', () => {
  it('passes a script on once though nothing in it ran, so it counts as uncovered', () => {
    const reported = new Set<string>();
    expect(newlyCovered([script('1', 0, 0)], reported)).toHaveLength(1);
    expect(newlyCovered([script('1', 0, 0)], reported)).toHaveLength(0);
  });

  it('passes a known script on again whenever something in it ran', () => {
    const reported = new Set(['1']);
    expect(newlyCovered([script('1', 0, 3), script('2', 0)], reported)).toHaveLength(2);
  });
});
