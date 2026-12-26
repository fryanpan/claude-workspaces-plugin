import { describe, expect, it } from 'vitest';
import { placeWhenReady } from '../src/whiteboard/place-when-ready.ts';

/** A whiteboard told where to look before its canvas has loaded. */
function canvas() {
  const at: Array<[number, number]> = [];
  return { at, centreOn: (x: number, y: number) => void at.push([x, y]) };
}

describe('placeWhenReady', () => {
  it('shows the newest place asked for before the canvas, once it is there', () => {
    const place = placeWhenReady();
    const c = canvas();
    place.show(10, 20);
    place.show(300, 400);
    place.ready(c);
    expect(c.at).toEqual([[300, 400]]);
    place.show(5, 6);
    expect(c.at).toEqual([
      [300, 400],
      [5, 6],
    ]);
  });

  it('leaves the view alone when no place was asked for', () => {
    const c = canvas();
    placeWhenReady().ready(c);
    expect(c.at).toEqual([]);
  });
});
