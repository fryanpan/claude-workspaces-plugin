// @vitest-environment node
/**
 * The sketch on a map, with the map and the drawing tool stood in for: a
 * finished drawing becomes a stroke in the model in the chosen colour on
 * the active layer, a stroke from another page reaches the map's source,
 * the eraser deletes the stroke under the pointer, and a link's stroke is
 * outlined and fitted to. The real MapLibre and Terra Draw run in the app's
 * own browser tests; this file holds the module's own decisions.
 */
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  DRAW_MODES,
  type SketchDraw,
  type SketchMapLike,
  mountSketch,
} from '../src/sketch-maplibre.ts';
import { type SketchFeatureCollection, createSketch } from '../src/sketch-model.ts';

const LINE: Array<[number, number]> = [
  [-122.43, 37.76],
  [-122.41, 37.77],
];

type Handler = (ev: { point: { x: number; y: number } }) => void;

class FakeMap implements SketchMapLike {
  sources = new Map<string, { data: SketchFeatureCollection }>();
  layers = new Map<string, Record<string, unknown>>();
  filters = new Map<string, unknown>();
  handlers = new Map<string, Set<Handler>>();
  fitted: unknown[] = [];
  /** What `queryRenderedFeatures` answers, by stroke id. */
  under: string[] = [];
  canvas = { style: { cursor: '' } };
  addSource(id: string, src: { data: SketchFeatureCollection }) {
    const source = {
      data: src.data,
      setData: (d: SketchFeatureCollection) => {
        source.data = d;
      },
    };
    this.sources.set(id, source);
  }
  getSource(id: string) {
    return this.sources.get(id);
  }
  removeSource(id: string) {
    this.sources.delete(id);
  }
  addLayer(layer: { id: string; filter?: unknown }) {
    this.layers.set(layer.id, layer);
    if (layer.filter) this.filters.set(layer.id, layer.filter);
  }
  getLayer(id: string) {
    return this.layers.get(id);
  }
  removeLayer(id: string) {
    this.layers.delete(id);
  }
  setFilter(id: string, f: unknown) {
    this.filters.set(id, f);
  }
  on(type: string, fn: Handler) {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type)?.add(fn);
  }
  off(type: string, fn: Handler) {
    this.handlers.get(type)?.delete(fn);
  }
  fire(type: string, x = 10, y = 10) {
    for (const fn of this.handlers.get(type) ?? []) fn({ point: { x, y } });
  }
  fitBounds(b: unknown) {
    this.fitted.push(b);
  }
  queryRenderedFeatures() {
    return this.under.map((id) => ({ properties: { id } }));
  }
  getCanvas() {
    return this.canvas;
  }
}

class FakeDraw implements SketchDraw {
  mode = '';
  started = false;
  styles = new Map<string, Record<string, unknown>>();
  features = new Map<string, { geometry: { type: string; coordinates: unknown } }>();
  finish: ((id: string, ctx: { action: string }) => void) | null = null;
  start() {
    this.started = true;
  }
  stop() {
    this.started = false;
  }
  setMode(m: string) {
    this.mode = m;
  }
  on(_e: 'finish', fn: (id: string | number, ctx: { action: string }) => void) {
    this.finish = fn as (id: string, ctx: { action: string }) => void;
  }
  getSnapshotFeature(id: string | number) {
    return this.features.get(String(id));
  }
  removeFeatures(ids: Array<string | number>) {
    for (const id of ids) this.features.delete(String(id));
  }
  updateModeOptions(mode: string, o: { styles: Record<string, unknown> }) {
    this.styles.set(mode, o.styles);
  }
  rearmed = 0;
  rearm() {
    this.rearmed++;
  }
  /** As if the person finished drawing `coordinates`. */
  draw(coordinates: unknown) {
    this.features.set('f1', { geometry: { type: 'LineString', coordinates } });
    this.finish?.('f1', { action: 'draw' });
  }
}

function setup(readOnly = false) {
  const doc = new Y.Doc();
  const model = createSketch(doc, { me: { id: 'alice', name: 'Alice' } });
  const map = new FakeMap();
  let draw: FakeDraw | null = null;
  const view = mountSketch(map, model, {
    readOnly,
    createDraw: () => {
      draw = new FakeDraw();
      return draw;
    },
  });
  return { doc, model, map, view, draw: draw as FakeDraw | null };
}

const source = (map: FakeMap) => map.sources.get('cw-sketch')?.data.features ?? [];

describe('the sketch on a MapLibre map', () => {
  it('turns a finished drawing into a stroke in the chosen colour, and drops it from the tool', () => {
    const { model, map, view, draw } = setup();
    view.setTool('freehand');
    expect(draw?.mode).toBe(DRAW_MODES.freehand);
    view.setColor('#3ca951');
    expect(draw?.styles.get(DRAW_MODES.freehand)?.lineStringColor).toBe('#3ca951');
    draw?.draw(LINE);
    const [s] = model.strokes();
    expect(s?.color).toBe('#3ca951');
    expect(s?.kind).toBe('freehand');
    expect(s?.layerId).toBe(view.layerId());
    expect(draw?.features.size).toBe(0);
    expect(source(map).map((f) => f.id)).toEqual([s?.id]);
    // Ready for the next stroke at once, so a quick second one is kept.
    expect(draw?.rearmed).toBe(1);
  });

  it('records a straight line as a line', () => {
    const { model, view, draw } = setup();
    view.setTool('line');
    expect(draw?.mode).toBe(DRAW_MODES.line);
    draw?.draw(LINE);
    expect(model.strokes()[0]?.kind).toBe('line');
  });

  it('draws a stroke another page added', () => {
    const { doc, map } = setup();
    const other = createSketch(doc, { me: { id: 'bob' } });
    const layer = other.ensureLayer();
    const id = other.addStroke({
      layerId: layer,
      color: '#a463f2',
      kind: 'line',
      coordinates: LINE,
    });
    expect(source(map).map((f) => f.id)).toEqual([id]);
  });

  it('erases the stroke under the pointer only with the eraser, and undo brings it back', () => {
    const { model, map, view, draw } = setup();
    view.setTool('freehand');
    draw?.draw(LINE);
    const id = model.strokes()[0]?.id as string;
    map.under = [id];
    map.fire('click');
    expect(model.strokes()).toHaveLength(1);
    view.setTool('eraser');
    expect(map.canvas.style.cursor).toBe('crosshair');
    map.fire('click');
    expect(model.strokes()).toEqual([]);
    expect(source(map)).toEqual([]);
    model.undo();
    expect(source(map).map((f) => f.id)).toEqual([id]);
  });

  it('outlines and fits to a selected stroke', () => {
    const { model, map, view, draw } = setup();
    view.setTool('line');
    draw?.draw(LINE);
    const id = model.strokes()[0]?.id as string;
    view.select(id);
    expect(map.filters.get('cw-sketch-selected')).toEqual(['==', ['get', 'id'], id]);
    expect(view.fitToStroke(id)).toBe(true);
    expect(map.fitted).toEqual([
      [
        [-122.43, 37.76],
        [-122.41, 37.77],
      ],
    ]);
    expect(view.fitToStroke('gone')).toBe(false);
  });

  it('offers no tools read-only, and cleans up after itself', () => {
    const { map, view, draw } = setup(true);
    expect(draw).toBeNull();
    view.setTool('freehand');
    expect(view.tool()).toBe('pan');
    view.destroy();
    expect(map.layers.size).toBe(0);
    expect(map.sources.size).toBe(0);
  });

  it('holds the map’s own clicks off while drawing or erasing, and erases at the click', () => {
    const doc = new Y.Doc();
    const model = createSketch(doc, { me: { id: 'alice' } });
    const map = new FakeMap();
    const listeners = new Map<
      string,
      (e: { type: string; clientX?: number; clientY?: number; stopPropagation(): void }) => void
    >();
    const container = {
      addEventListener: (t: string, fn: never) => listeners.set(t, fn),
      removeEventListener: (t: string) => listeners.delete(t),
      getBoundingClientRect: () => ({ left: 100, top: 50 }),
    };
    (map as unknown as { getContainer: () => unknown }).getContainer = () => container;
    let draw: FakeDraw | null = null;
    const view = mountSketch(map, model, {
      pickOnClick: true,
      casing: { color: '#2b2b2b' },
      createDraw: () => {
        draw = new FakeDraw();
        return draw;
      },
    });
    const click = (x = 110, y = 60) => {
      let stopped = false;
      listeners.get('click')?.({
        type: 'click',
        clientX: x,
        clientY: y,
        stopPropagation: () => {
          stopped = true;
        },
      });
      return stopped;
    };
    // Every stroke has a solid edge under it.
    expect(map.layers.get('cw-sketch-edge')).toBeTruthy();
    // Move tool: the host's clicks go through, and a click on a stroke picks it.
    view.setTool('freehand');
    (draw as FakeDraw | null)?.draw(LINE);
    const id = model.strokes()[0]?.id as string;
    view.setTool('pan');
    expect(click()).toBe(false);
    map.under = [id];
    map.fire('click');
    expect(view.selected()).toBe(id);
    // Drawing: held off, nothing erased.
    view.setTool('freehand');
    expect(click()).toBe(true);
    expect(model.strokes()).toHaveLength(1);
    // Eraser: held off, and the stroke under the click is erased.
    view.setTool('eraser');
    expect(click()).toBe(true);
    expect(model.strokes()).toEqual([]);
    view.destroy();
    expect(listeners.size).toBe(0);
    expect(map.layers.size).toBe(0);
  });
});
