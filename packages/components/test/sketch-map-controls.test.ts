/**
 * The map's own buttons while a drawing tool is on. MapLibre keeps its
 * controls (zoom, reset, full screen) inside the map's container but beside
 * the canvas, so holding the map's handlers off must stop at the canvas: a
 * press on a button still reaches it, and a press on the map still does not
 * reach the host.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { type SketchMapLike, type SketchTool, mountSketch } from '../src/sketch-maplibre.ts';
import { createSketch } from '../src/sketch-model.ts';

const PRESS = ['mousedown', 'mouseup', 'click', 'dblclick', 'touchstart', 'touchend'];

/** A map's DOM as MapLibre lays it out. */
function page() {
  const container = document.createElement('div');
  const surface = document.createElement('div');
  const canvas = document.createElement('canvas');
  const button = document.createElement('button');
  surface.append(canvas);
  container.append(surface, button);
  document.body.append(container);
  return { container, surface, canvas, button };
}

function mount(strokeUnderPointer = false) {
  const dom = page();
  const model = createSketch(new Y.Doc(), { me: { id: 'alice' } });
  const stroke = model.addStroke({
    layerId: model.ensureLayer(),
    color: '#4269d0',
    kind: 'line',
    coordinates: [
      [-122.43, 37.76],
      [-122.41, 37.77],
    ],
  });
  const map: SketchMapLike = {
    addSource: () => {},
    getSource: () => undefined,
    removeSource: () => {},
    addLayer: () => {},
    getLayer: () => undefined,
    removeLayer: () => {},
    setFilter: () => {},
    on: () => {},
    off: () => {},
    fitBounds: () => {},
    queryRenderedFeatures: () => (strokeUnderPointer ? [{ properties: { id: stroke } }] : []),
    getCanvas: () => dom.canvas,
    getContainer: () => dom.container,
    getCanvasContainer: () => dom.surface,
  };
  const view = mountSketch(map, model, {
    createDraw: () => ({
      start() {},
      stop() {},
      setMode() {},
      on() {},
      getSnapshotFeature: () => undefined,
      removeFeatures() {},
      updateModeOptions() {},
    }),
  });
  return { ...dom, model, view };
}

/** Which of a press's events on `el` reach a listener on `at`. */
function reaching(el: Element, at: Element): string[] {
  const seen: string[] = [];
  const note = (e: Event) => seen.push(e.type);
  for (const t of PRESS) at.addEventListener(t, note);
  for (const t of PRESS) el.dispatchEvent(new Event(t, { bubbles: true, cancelable: true }));
  for (const t of PRESS) at.removeEventListener(t, note);
  return seen;
}

afterEach(() => document.body.replaceChildren());

describe('the map’s own buttons while sketching', () => {
  it.each<SketchTool>(['freehand', 'line', 'eraser'])('work with the %s tool on', (tool) => {
    const { view, button } = mount();
    view.setTool(tool);
    expect(reaching(button, button)).toEqual(PRESS);
  });

  it('holds a press on the map itself off the map and the host page', () => {
    const { view, canvas, surface, container } = mount();
    expect(reaching(canvas, surface)).toEqual(PRESS);
    view.setTool('freehand');
    expect(reaching(canvas, surface)).toEqual([]);
    expect(reaching(canvas, container)).toEqual([]);
    view.destroy();
    expect(reaching(canvas, surface)).toEqual(PRESS);
  });

  it('erases at a click on the map, not at a click on a button over a stroke', () => {
    const { view, model, button, canvas } = mount(true);
    view.setTool('eraser');
    button.click();
    expect(model.strokes()).toHaveLength(1);
    canvas.click();
    expect(model.strokes()).toEqual([]);
  });
});
