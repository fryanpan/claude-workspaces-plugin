/**
 * `ChurnMap` answers like a `Map`, in the same order, across the copies it
 * makes of itself; and a leftover reference to an early table keeps one
 * generation of entries rather than every one since.
 */
import { describe, expect, it } from 'bun:test';
import { ChurnMap } from '../src/churn-map.ts';

describe('ChurnMap', () => {
  it('holds what a Map would, in the same order, through many moves and deletes', () => {
    const plain = new Map<string, number>();
    const churned = new ChurnMap<string, number>();
    for (let n = 0; n < 5000; n++) {
      const key = `quay-${(n * 7) % 400}`;
      expect(churned.delete(key)).toBe(plain.delete(key));
      if (n % 5 !== 0) {
        plain.set(key, n);
        churned.set(key, n);
      }
    }
    expect([...churned]).toEqual([...plain]);
    expect([...churned.values()]).toEqual([...plain.values()]);
    expect(churned.size).toBe(plain.size);
    expect(churned.get('quay-1')).toBe(plain.get('quay-1') as number);
    expect(churned.has('no such quay')).toBe(false);
  });

  it('visits every entry once when a loop deletes as it goes', () => {
    const map = new ChurnMap<number, number>();
    for (let n = 0; n < 2000; n++) map.set(n, n);
    const visited: number[] = [];
    for (const [key] of map) {
      visited.push(key);
      map.delete(key);
    }
    expect(visited).toEqual(Array.from({ length: 2000 }, (_, n) => n));
    expect(map.size).toBe(0);
  });

  it('lets go of deleted entries while an iterator from the start is held', async () => {
    const map = new ChurnMap<number, object>();
    const made: WeakRef<object>[] = [];
    const add = (n: number): void => {
      const value = { n };
      made.push(new WeakRef(value));
      map.set(n, value);
      map.delete(n - 100);
    };
    for (let n = 0; n < 100; n++) add(n);
    const paused = map.values();
    paused.next();
    for (let n = 100; n < 5000; n++) {
      add(n);
      if (n % 100 === 0) await new Promise((r) => setImmediate(r));
    }
    Bun.gc(true);
    await new Promise((r) => setImmediate(r));
    Bun.gc(true);
    expect(map.size).toBe(100);
    expect(made.filter((r) => r.deref() !== undefined).length).toBeLessThan(1000);
    expect(paused.next().done).toBe(false);
  });
});
