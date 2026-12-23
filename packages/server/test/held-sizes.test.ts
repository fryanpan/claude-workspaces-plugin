/**
 * The registry behind the memory line's `sizes` fields: it counts what is
 * held now, names what grew since the last line, and says when it could not
 * read a size.
 */
import { describe, expect, it } from 'bun:test';
import {
  HeldSizes,
  HeldSizesLine,
  formatHeldSizes,
  heldSizes,
  tracked,
  trackedNested,
} from '../src/held-sizes.ts';
import { MemoryLog } from '../src/memory-log.ts';

const count = (c: { size: number }) => c.size;

describe('HeldSizes', () => {
  it('reads a collection as it is now, not as it was registered', () => {
    const sizes = new HeldSizes();
    const map = sizes.register('a', new Map<string, number>(), count);
    expect(sizes.read().get('a')).toEqual({ n: 0 });
    map.set('x', 1).set('y', 2);
    expect(sizes.read().get('a')).toEqual({ n: 2 });
    map.clear();
    expect(sizes.read().get('a')).toEqual({ n: 0 });
  });

  it('adds up every owner under one label, entries and bytes', () => {
    const sizes = new HeldSizes();
    const owners = [new Set([1]), new Set([1, 2])];
    for (const o of owners) sizes.register('a', o, (s) => ({ n: s.size, bytes: s.size * 10 }));
    expect(sizes.read().get('a')).toEqual({ n: 3, bytes: 30 });
    expect(owners).toHaveLength(2);
  });

  it('still counts every live owner once past the sweep', () => {
    const sizes = new HeldSizes();
    const owners = Array.from({ length: 100 }, () => new Set([1]));
    for (const o of owners) sizes.register('a', o, count);
    expect(sizes.read().get('a')?.n).toBe(owners.length);
  });

  it('marks a label whose reader throws, and still reads the others', () => {
    const sizes = new HeldSizes();
    const bad = sizes.register('bad', new Set(), () => {
      throw new Error('no');
    });
    const good = sizes.register('good', new Set([1]), count);
    const line = new HeldSizesLine(sizes).take();
    expect(line).toBe('sizes=good:1 sizesBytes=none sizesUnread=bad');
    expect([bad.size, good.size]).toEqual([0, 1]);
  });
});

describe('tracked and trackedNested', () => {
  it('hand back the collection, counted by its entries', () => {
    const map = new Map([['x', 1]]);
    expect(tracked('test.map', map)).toBe(map);
    const list = tracked('test.list', [1, 2, 3]);
    list.push(4);
    const nested = trackedNested('test.nested', new Map<string, number[]>([['x', [1, 2]]]));
    nested.set('y', [3]);
    const now = heldSizes.read();
    expect(now.get('test.map')?.n).toBe(1);
    expect(now.get('test.list')?.n).toBe(4);
    expect(now.get('test.nested')?.n).toBe(3);
  });
});

describe('the sizes fields', () => {
  it('name the largest first, and leave growth off the first line', () => {
    const now = new Map([
      ['small', { n: 1 }],
      ['empty', { n: 0 }],
      ['large', { n: 50, bytes: 2048 }],
    ]);
    expect(formatHeldSizes(now, null)).toBe('sizes=large:50,small:1 sizesBytes=large:2KB');
  });

  it('name what grew since the line before, whatever its size', () => {
    const sizes = new HeldSizes();
    const big = sizes.register('big', new Set(Array.from({ length: 500 }, (_, i) => i)), count);
    const leak = sizes.register('leak', [] as string[], (l) => ({
      n: l.length,
      bytes: l.join('').length,
    }));
    const line = new HeldSizesLine(sizes);
    line.take();
    big.delete(0);
    leak.push('x'.repeat(4096));
    expect(line.take()).toBe(
      'sizes=big:499,leak:1 sizesGrew=leak:+1 sizesBytes=leak:4KB sizesBytesGrew=leak:+4KB',
    );
    expect(line.take()).toBe(
      'sizes=big:499,leak:1 sizesGrew=none sizesBytes=leak:4KB sizesBytesGrew=none',
    );
  });

  it('end the memory line, and a failure to read them does not cost it', () => {
    const lineWith = (readSizes?: () => string) =>
      new MemoryLog({
        stats: () => ({
          rssMb: 100,
          residentDocs: 1,
          bindings: 0,
          activeBindings: 0,
          awareness: 0,
          timers: 0,
          activations: [],
          activationsTotal: 0,
        }),
        readFootprint: () => null,
        write: () => {},
        readHeapBytes: () => 0,
        readHeapTypes: () => null,
        ...(readSizes ? { readSizes } : {}),
      }).sample();
    expect(lineWith(() => 'sizes=a:1')).toEndWith(' sizes=a:1');
    expect(lineWith()).not.toContain('sizes=');
    const failed = lineWith(() => {
      throw new Error('no');
    });
    expect(failed).toStartWith('[doc-store] mem rss=');
    expect(failed).toEndWith(' sizes=unavailable');
  });
});
