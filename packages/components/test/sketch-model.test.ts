// @vitest-environment node
/**
 * The shared sketch model on real Yjs docs: a stroke drawn on one page
 * reaches another, undo and redo touch only this page's own changes and
 * skip a step somebody else has since changed, and junk written into the
 * doc by another client is never read as a stroke.
 */
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  HIGHLIGHTER_OBSERVABLE10_NO_RED,
  MAX_STROKE_POINTS,
  type SketchModel,
  cleanCoordinates,
  createSketch,
} from '../src/sketch-model.ts';

const LINE: Array<[number, number]> = [
  [-122.43, 37.76],
  [-122.42, 37.765],
  [-122.41, 37.77],
];

/** Two docs that pass every update to each other, as a room would. */
function pair(): { a: Y.Doc; b: Y.Doc } {
  const a = new Y.Doc();
  const b = new Y.Doc();
  a.on('update', (u: Uint8Array, origin: unknown) => {
    if (origin !== 'remote') Y.applyUpdate(b, u, 'remote');
  });
  b.on('update', (u: Uint8Array, origin: unknown) => {
    if (origin !== 'remote') Y.applyUpdate(a, u, 'remote');
  });
  return { a, b };
}

function models(): { alice: SketchModel; bob: SketchModel; a: Y.Doc } {
  const { a, b } = pair();
  return {
    a,
    alice: createSketch(a, { me: { id: 'alice', name: 'Alice' } }),
    bob: createSketch(b, { me: { id: 'bob', name: 'Bob' } }),
  };
}

describe('the sketch model', () => {
  it('gives another page the stroke one page drew, with its author', () => {
    const { alice, bob } = models();
    const layer = alice.addLayer({ name: 'Harborlight ideas' });
    const id = alice.addStroke({
      layerId: layer,
      color: '#4269d0',
      kind: 'freehand',
      coordinates: LINE,
    });
    expect(id).not.toBeNull();
    const seen = bob.stroke(id as string);
    expect(seen?.coordinates).toEqual(LINE);
    expect(seen?.createdBy).toBe('alice');
    expect(seen?.createdByName).toBe('Alice');
    expect(bob.layers().map((l) => l.name)).toEqual(['Harborlight ideas']);
  });

  it('tells an observer about a change made on another page', () => {
    const { alice, bob } = models();
    let calls = 0;
    bob.observe(() => calls++);
    alice.addLayer({ name: 'Riverbend' });
    expect(calls).toBeGreaterThan(0);
  });

  it('undoes and redoes its own stroke, on every page', () => {
    const { alice, bob } = models();
    const layer = alice.ensureLayer();
    const id = alice.addStroke({
      layerId: layer,
      color: '#3ca951',
      kind: 'line',
      coordinates: LINE,
    });
    expect(alice.undo()).toBe(true);
    expect(bob.stroke(id as string)).toBeNull();
    expect(alice.redo()).toBe(true);
    expect(bob.stroke(id as string)?.kind).toBe('line');
  });

  it('does not undo what another page did', () => {
    const { alice, bob } = models();
    const layer = alice.ensureLayer();
    alice.addStroke({ layerId: layer, color: '#3ca951', kind: 'line', coordinates: LINE });
    expect(bob.canUndo()).toBe(false);
    expect(bob.undo()).toBe(false);
    expect(alice.strokes()).toHaveLength(1);
  });

  it('skips an undo step somebody else has since changed', () => {
    const { alice, bob } = models();
    const layer = alice.addLayer({ name: 'Saltmarsh' });
    alice.renameLayer(layer, 'Saltmarsh walk');
    bob.renameLayer(layer, 'Saltmarsh loop');
    // Alice's rename is no longer the current name, so her undo leaves Bob's.
    expect(alice.undo()).toBe(false);
    expect(alice.layer(layer)?.name).toBe('Saltmarsh loop');
  });

  it('deletes a layer with its strokes as one step, and undo brings both back', () => {
    const { alice, bob } = models();
    const layer = alice.addLayer({ name: 'Layer 1' });
    alice.addStroke({ layerId: layer, color: '#a463f2', kind: 'freehand', coordinates: LINE });
    alice.addStroke({ layerId: layer, color: '#a463f2', kind: 'freehand', coordinates: LINE });
    bob.deleteLayer(layer);
    expect(alice.layers()).toEqual([]);
    expect(alice.strokes()).toEqual([]);
    expect(bob.undo()).toBe(true);
    expect(alice.layers()).toHaveLength(1);
    expect(alice.strokes(layer)).toHaveLength(2);
  });

  it('leaves hidden layers out of the map data, and bounds a stroke and a layer', () => {
    const { alice } = models();
    const shown = alice.addLayer({ name: 'Shown' });
    const hidden = alice.addLayer({ name: 'Hidden' });
    const s = alice.addStroke({
      layerId: shown,
      color: '#4269d0',
      kind: 'line',
      coordinates: LINE,
    });
    alice.addStroke({ layerId: hidden, color: '#efb118', kind: 'line', coordinates: LINE });
    alice.setLayerVisible(hidden, false);
    const fc = alice.toFeatureCollection();
    expect(fc.features.map((f) => f.id)).toEqual([s]);
    expect(fc.features[0]?.properties.color).toBe('#4269d0');
    expect(alice.toFeatureCollection({ includeHidden: true }).features).toHaveLength(2);
    expect(alice.bounds({ stroke: s as string })).toEqual([-122.43, 37.76, -122.41, 37.77]);
    expect(alice.bounds({ layer: shown })).toEqual([-122.43, 37.76, -122.41, 37.77]);
    expect(alice.bounds({ stroke: 'gone' })).toBeNull();
  });

  it('refuses a stroke with a bad colour, an unknown layer or too few points', () => {
    const { alice } = models();
    const layer = alice.ensureLayer();
    expect(
      alice.addStroke({ layerId: layer, color: 'red', kind: 'line', coordinates: LINE }),
    ).toBeNull();
    expect(
      alice.addStroke({ layerId: 'nope', color: '#4269d0', kind: 'line', coordinates: LINE }),
    ).toBeNull();
    expect(
      alice.addStroke({ layerId: layer, color: '#4269d0', kind: 'line', coordinates: [[0, 0]] }),
    ).toBeNull();
    expect(alice.strokes()).toEqual([]);
  });

  it('ignores junk another client wrote into the doc', () => {
    const { alice, a } = models();
    const layer = alice.ensureLayer();
    a.getMap('sketch.strokes').set('junk', { layerId: layer, color: '#4269d0', coordinates: 'x' });
    a.getMap('sketch.strokes').set('nan', {
      layerId: layer,
      color: '#4269d0',
      coordinates: [
        [Number.NaN, 1],
        [2, 2],
      ],
    });
    expect(alice.strokes()).toEqual([]);
  });

  it('redoes only the part of an undo it applied, so a redo never overwrites a newer edit', () => {
    // A step whose every change someone else overtook is not replayed.
    const { alice: a2, bob: b2 } = models();
    const l2 = a2.addLayer({ name: 'Loop' });
    a2.renameLayer(l2, 'Loop A');
    a2.setLayerVisible(l2, false);
    expect(a2.undo()).toBe(true); // visible again
    b2.setLayerVisible(l2, false); // Bob hides it after
    expect(a2.redo()).toBe(false); // her redo would overwrite Bob's value: skipped
    expect(a2.layer(l2)?.visible).toBe(false);
    // Partial: undo of a two-stroke erase where Bob re-erased one stroke since.
    const { alice: a3, bob: b3 } = models();
    const l3 = a3.addLayer({ name: 'Hatch' });
    const x = a3.addStroke({
      layerId: l3,
      color: '#4269d0',
      kind: 'line',
      coordinates: LINE,
    }) as string;
    const y = a3.addStroke({
      layerId: l3,
      color: '#4269d0',
      kind: 'line',
      coordinates: LINE,
    }) as string;
    a3.deleteStrokes([x, y]);
    expect(a3.undo()).toBe(true); // both back
    b3.deleteStrokes([y]); // Bob erases y
    expect(a3.redo()).toBe(true); // re-erases x only
    // Bob undoes his erase: y comes back. Alice's undo of her redo must not
    // touch y, and her later redo must not erase it either.
    expect(b3.undo()).toBe(true);
    expect(a3.strokes().map((s) => s.id)).toEqual([y]);
    expect(a3.undo()).toBe(true); // x back
    expect(
      a3
        .strokes()
        .map((s) => s.id)
        .sort(),
    ).toEqual([x, y].sort());
    expect(a3.redo()).toBe(true); // erases x again, never y
    expect(a3.strokes().map((s) => s.id)).toEqual([y]);
  });

  it('never orphans a stroke: undo keeps a layer someone else has drawn on since', () => {
    const { alice, bob } = models();
    const layer = alice.ensureLayer();
    const mine = alice.addStroke({
      layerId: layer,
      color: '#4269d0',
      kind: 'line',
      coordinates: LINE,
    });
    expect(bob.ensureLayer()).toBe(layer);
    const theirs = bob.addStroke({
      layerId: layer,
      color: '#a463f2',
      kind: 'line',
      coordinates: LINE,
    });
    expect(alice.undo()).toBe(true); // her stroke
    alice.undo(); // the layer: kept, because Bob's stroke is on it
    expect(alice.layer(layer)).not.toBeNull();
    expect(alice.strokes().map((s) => s.id)).toEqual([theirs]);
    expect(mine).not.toBe(theirs);
  });

  it('never orphans a stroke: redo skips a stroke whose layer someone else deleted', () => {
    const { alice, bob, a } = models();
    const layer = alice.ensureLayer();
    const drawn = alice.addStroke({
      layerId: layer,
      color: '#4269d0',
      kind: 'line',
      coordinates: LINE,
    }) as string;
    const erased = alice.addStroke({
      layerId: layer,
      color: '#efb118',
      kind: 'line',
      coordinates: LINE,
    }) as string;
    alice.deleteStrokes([erased]);
    // Undo back past both strokes, so each one's drawing is a redo step.
    expect(alice.undo()).toBe(true); // the erase: `erased` is back
    expect(alice.undo()).toBe(true); // `erased` drawn: gone again
    expect(alice.undo()).toBe(true); // `drawn` drawn: gone
    // Bob deletes the layer while Alice's redo stack still holds both strokes.
    bob.deleteLayer(layer);
    expect(alice.redo()).toBe(false);
    expect(alice.redo()).toBe(false);
    const raw = a.getMap('sketch.strokes');
    expect(raw.has(drawn)).toBe(false);
    expect(raw.has(erased)).toBe(false);
    expect(raw.size).toBe(0);
  });

  it('never orphans a stroke: undo of an erase skips a stroke whose layer someone else deleted', () => {
    const { alice, bob, a } = models();
    const layer = alice.ensureLayer();
    const id = alice.addStroke({
      layerId: layer,
      color: '#4269d0',
      kind: 'line',
      coordinates: LINE,
    }) as string;
    alice.deleteStrokes([id]);
    bob.deleteLayer(layer);
    expect(alice.undo()).toBe(false);
    expect(a.getMap('sketch.strokes').has(id)).toBe(false);
  });

  it('treats a stroke whose layer was deleted under it as deleted', () => {
    const { alice, a } = models();
    const layer = alice.ensureLayer();
    const id = alice.addStroke({
      layerId: layer,
      color: '#4269d0',
      kind: 'line',
      coordinates: LINE,
    }) as string;
    // A delete that raced a stroke in flight: the layer goes, the stroke stays.
    a.getMap('sketch.layers').delete(layer);
    expect(alice.stroke(id)).toBeNull();
    expect(alice.strokes()).toEqual([]);
    expect(alice.toFeatureCollection({ includeHidden: true }).features).toEqual([]);
  });

  it('ignores a layer or stroke whose id is not an id', () => {
    const { alice, a } = models();
    const layer = alice.ensureLayer();
    a.getMap('sketch.layers').set('"]){x}', { name: 'bad', visible: true, order: 1 });
    a.getMap('sketch.strokes').set('a b"', { layerId: layer, color: '#4269d0', coordinates: LINE });
    a.getMap('sketch.strokes').set('ok1', { layerId: '"]x', color: '#4269d0', coordinates: LINE });
    expect(alice.layers().map((l) => l.id)).toEqual([layer]);
    expect(alice.strokes()).toEqual([]);
  });

  it('rounds, dedupes and thins a long stroke', () => {
    const many = Array.from({ length: MAX_STROKE_POINTS * 3 }, (_, i): [number, number] => [
      -122 + i * 1e-5,
      37.7,
    ]);
    const clean = cleanCoordinates(many);
    expect(clean).toHaveLength(MAX_STROKE_POINTS);
    expect(clean?.[0]).toEqual([-122, 37.7]);
    expect(
      cleanCoordinates([
        [1.123456789, 2],
        [1.1234568, 2],
        [3, 4],
      ]),
    ).toEqual([
      [1.123457, 2],
      [3, 4],
    ]);
  });

  it('offers five highlighter colours with no red', () => {
    expect(HIGHLIGHTER_OBSERVABLE10_NO_RED).toHaveLength(5);
    for (const c of HIGHLIGHTER_OBSERVABLE10_NO_RED) {
      const r = Number.parseInt(c.slice(1, 3), 16);
      const g = Number.parseInt(c.slice(3, 5), 16);
      const b = Number.parseInt(c.slice(5, 7), 16);
      // A red dominates both other channels by a wide margin.
      expect(r > 1.6 * g && r > 1.6 * b, c).toBe(false);
    }
  });
});
