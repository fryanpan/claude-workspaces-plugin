import { describe, expect, it } from 'vitest';
import { applyChanges, changesBetween, mapPos, matchRuns, rebase } from '../src/rich-text/diff.ts';

/** A small repeatable sequence, so a failure here is the same failure in CI. */
function sequence(seed: number): () => number {
  let n = seed;
  return () => {
    n = (n * 1103515245 + 12345) % 2147483648;
    return n;
  };
}

describe('the changes between two texts', () => {
  it('turn the first into the second, for many pairs', () => {
    const next = sequence(7);
    const word = () => 'ab cd\n'[next() % 6] as string;
    for (let round = 0; round < 300; round++) {
      const a = Array.from({ length: next() % 30 }, word).join('');
      const letters = a.split('');
      for (let k = next() % 5; k > 0; k--) {
        letters.splice(next() % (letters.length + 1), next() % 3, word());
      }
      const b = letters.join('');
      expect(applyChanges(a, changesBetween(a, b))).toBe(b);
    }
  });

  it('match in order, and only what is equal', () => {
    const next = sequence(3);
    for (let round = 0; round < 200; round++) {
      const a = Array.from({ length: next() % 12 }, () => next() % 3);
      const b = Array.from({ length: next() % 12 }, () => next() % 3);
      let x = 0;
      let y = 0;
      for (const run of matchRuns(a, b)) {
        expect(run.a).toBeGreaterThanOrEqual(x);
        expect(run.b).toBeGreaterThanOrEqual(y);
        expect(a.slice(run.a, run.a + run.n)).toEqual(b.slice(run.b, run.b + run.n));
        x = run.a + run.n;
        y = run.b + run.n;
      }
    }
  });

  it('are one letter for one letter typed', () => {
    expect(changesBetween('Alice and Bob', 'Alice, and Bob')).toEqual([
      { from: 5, to: 5, insert: ',', at: 5 },
    ]);
  });

  it('never cut an emoji in two', () => {
    const changes = changesBetween('go 😀 now', 'go 😁 now');
    expect(changes).toEqual([{ from: 3, to: 5, insert: '😁', at: 3 }]);
  });
});

describe('a change moved past another', () => {
  it('lands on the same words', () => {
    const base = 'one two three';
    const mine = changesBetween(base, 'one two 3');
    const theirs = changesBetween(base, 'zero one two three');
    expect(applyChanges(applyChanges(base, theirs), rebase(mine, theirs))).toBe('zero one two 3');
  });

  it('keeps an insertion on its side of a position', () => {
    const insert = [{ from: 2, to: 2, insert: 'xy' }];
    expect(mapPos(insert, 2, -1)).toBe(2);
    expect(mapPos(insert, 2, 1)).toBe(4);
  });
});
