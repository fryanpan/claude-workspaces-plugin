import { describe, expect, it } from 'vitest';
import {
  MAX_DOCS,
  type ReturnSpot,
  findSpotIndex,
  loadSpot,
  readSpots,
  saveSpot,
} from '../src/doc/scroll-return.ts';

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => {
      data.set(k, v);
    },
    data,
  };
}

const spot = (over: Partial<ReturnSpot> = {}): ReturnSpot => ({
  id: null,
  index: 3,
  text: 'Riverbend section 3',
  offset: 12,
  savedAt: 1,
  ...over,
});

describe('the remembered spots', () => {
  it('reads back the spot saved for a doc', () => {
    const s = memoryStorage();
    saveSpot(s, 'harborlight', spot());
    expect(loadSpot(s, 'harborlight')).toEqual(spot());
    expect(loadSpot(s, 'saltmarsh')).toBeNull();
  });

  it('reads an unreadable store as empty', () => {
    expect(readSpots(memoryStorage({ 'cw-doc-return': '{not json' }))).toEqual({});
    expect(readSpots(memoryStorage({ 'cw-doc-return': '[1,2]' }))).toEqual({});
    const throwing = {
      getItem: () => {
        throw new Error('denied');
      },
    };
    expect(readSpots(throwing)).toEqual({});
  });

  it('drops a malformed entry and keeps the rest', () => {
    const raw = JSON.stringify({
      harborlight: spot(),
      riverbend: { ...spot(), offset: 'twelve' },
      saltmarsh: { ...spot(), index: -1 },
    });
    expect(Object.keys(readSpots(memoryStorage({ 'cw-doc-return': raw })))).toEqual([
      'harborlight',
    ]);
  });

  it('keeps only the most recently saved docs', () => {
    const s = memoryStorage();
    for (let i = 0; i < MAX_DOCS + 5; i++) saveSpot(s, `doc-${i}`, spot({ savedAt: i }));
    const kept = readSpots(s);
    expect(Object.keys(kept)).toHaveLength(MAX_DOCS);
    expect(kept['doc-0']).toBeUndefined();
    expect(kept[`doc-${MAX_DOCS + 4}`]).toBeDefined();
  });

  it('survives a store that refuses the write', () => {
    const s = {
      getItem: () => null,
      setItem: () => {
        throw new Error('quota');
      },
    };
    expect(() => saveSpot(s, 'harborlight', spot())).not.toThrow();
  });
});

describe('finding the block a spot names', () => {
  const list = [
    { id: 'a', text: 'Harborlight trip notes' },
    { id: null, text: 'Riverbend section 1' },
    { id: null, text: '' },
    { id: 'd', text: 'Riverbend section 3' },
  ];
  const blocks = {
    count: list.length,
    id: (i: number) => list[i]?.id ?? null,
    text: (i: number) => list[i]?.text ?? '',
  };

  it('finds it by id first, wherever it moved', () => {
    expect(findSpotIndex(blocks, spot({ id: 'd', index: 0, text: 'other' }))).toBe(3);
  });

  it('finds it by index when that block still starts with the same words', () => {
    expect(findSpotIndex(blocks, spot({ index: 2, text: '' }))).toBe(2);
  });

  it('finds it by its words when its index moved', () => {
    expect(findSpotIndex(blocks, spot({ index: 0, text: 'Riverbend section 1' }))).toBe(1);
  });

  it('finds nothing when no block matches', () => {
    expect(findSpotIndex(blocks, spot({ id: 'gone', index: 9, text: 'Saltmarsh' }))).toBe(-1);
  });
});
