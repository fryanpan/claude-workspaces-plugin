/**
 * The count of round trips `first-content-browser.test.ts` reports: requests
 * that ran beside each other are one wait, and one that came from the
 * browser's cache is none.
 */
import { describe, expect, it } from 'vitest';
import { type PageLoad, median, tripsInSeries } from './first-content-reading.ts';

const trip = (name: string, start: number, end: number) => ({ name, asked: start, start, end });
const load = (contentMs: number | null, trips: PageLoad['trips']): PageLoad => ({
  contentMs,
  pageWaitMs: 150,
  pageEndMs: 160,
  trips,
  frameAskedMs: null,
  mockWidth: null,
  windowWidth: 430,
});

describe('the trips a load waited for one after another', () => {
  it('counts a chain once however many requests ran beside it', () => {
    const l = load(1_000, [
      trip('entry', 170, 330),
      trip('style', 170, 340),
      trip('chunk', 335, 500),
      trip('session', 505, 660),
    ]);
    expect(tripsInSeries(l, 150)).toEqual(['page', 'entry', 'chunk', 'session']);
  });

  it('leaves out an answer from the cache and a request that ended after the content', () => {
    const l = load(500, [
      trip('entry', 170, 172),
      trip('session', 175, 330),
      trip('late', 335, 600),
    ]);
    expect(tripsInSeries(l, 150)).toEqual(['page', 'session']);
  });

  it('counts nothing for a page whose content never came', () => {
    expect(tripsInSeries(load(null, [trip('entry', 170, 330)]), 150)).toEqual([]);
  });

  it('takes the middle of an odd count and the mean of the two in an even one', () => {
    expect(median([9, 1, 5])).toBe(5);
    expect(median([1, 3, 5, 9])).toBe(4);
  });
});
