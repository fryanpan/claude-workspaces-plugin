/**
 * The sketch side panel in a DOM: its buttons drive the view and the model,
 * a stroke drawn on another page appears in its list, a copied link names
 * the stroke, presence shows who else is here, and a layer name being typed
 * survives a redraw caused by somebody else's change.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { sketchLink } from '../src/sketch-link.ts';
import type { SketchMapLike, SketchView } from '../src/sketch-maplibre.ts';
import { mountSketch } from '../src/sketch-maplibre.ts';
import { createSketch } from '../src/sketch-model.ts';
import { type SketchPerson, mountSketchPanel } from '../src/sketch-panel.ts';

const LINE: Array<[number, number]> = [
  [-122.43, 37.76],
  [-122.41, 37.77],
];

/** A map that accepts everything and draws nothing. */
const quietMap = (): SketchMapLike => {
  const has = new Set<string>();
  return {
    addSource: (id: string) => has.add(id),
    getSource: (id: string) => (has.has(id) ? { setData: () => {} } : undefined),
    removeSource: (id: string) => has.delete(id),
    addLayer: (l: unknown) => has.add((l as { id: string }).id),
    getLayer: (id: string) => (has.has(id) ? {} : undefined),
    removeLayer: (id: string) => has.delete(id),
    setFilter: () => {},
    on: () => {},
    off: () => {},
    fitBounds: () => {},
    queryRenderedFeatures: () => [],
    getCanvas: () => ({ style: { cursor: '' } }),
  };
};

const noDraw = () => ({
  start() {},
  stop() {},
  setMode() {},
  on() {},
  getSnapshotFeature: () => undefined,
  removeFeatures() {},
  updateModeOptions() {},
});

let cleanup: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanup) c();
  cleanup = [];
  document.body.replaceChildren();
});

function setup() {
  const doc = new Y.Doc();
  const model = createSketch(doc, { me: { id: 'alice', name: 'Alice' } });
  const view: SketchView = mountSketch(quietMap(), model, { createDraw: noDraw });
  const copied: string[] = [];
  let announce: (here: SketchPerson[]) => void = () => {};
  const el = document.createElement('aside');
  document.body.append(el);
  const panel = mountSketchPanel(el, {
    model,
    view,
    linkFor: (t) => sketchLink('https://harborlight.example/map?v=1', t),
    copy: (text) => {
      copied.push(text);
    },
    presence: {
      onChange(fn) {
        announce = fn;
        return () => {};
      },
    },
  });
  cleanup.push(() => panel.destroy());
  return { doc, model, view, el, copied, announce: (h: SketchPerson[]) => announce(h) };
}

const button = (el: HTMLElement, label: string): HTMLButtonElement => {
  const b = [...el.querySelectorAll('button')].find(
    (x) => x.textContent === label || x.getAttribute('aria-label') === label,
  );
  if (!b) throw new Error(`no button ${label}`);
  return b;
};

describe('the sketch panel', () => {
  it('switches tools and colours, and marks the one in use', () => {
    const { el, view } = setup();
    button(el, 'Draw').click();
    expect(view.tool()).toBe('freehand');
    expect(button(el, 'Draw').getAttribute('aria-pressed')).toBe('true');
    button(el, 'Green').click();
    expect(view.color()).toBe('#3ca951');
    expect(button(el, 'Green').getAttribute('aria-pressed')).toBe('true');
    expect(el.querySelectorAll('.cw-sketch-swatch')).toHaveLength(5);
  });

  it('lists a stroke drawn on another page, copies a link to it and undoes nothing of theirs', async () => {
    const { doc, el, copied, model } = setup();
    const bob = createSketch(doc, { me: { id: 'bob', name: 'Bob' } });
    const layer = bob.ensureLayer('Riverbend');
    const id = bob.addStroke({ layerId: layer, color: '#a463f2', kind: 'line', coordinates: LINE });
    expect(el.querySelector(`[data-stroke="${id}"]`)?.textContent).toContain('Bob');
    // One control per row until a stroke is picked.
    expect(el.querySelectorAll(`[data-stroke="${id}"] button`)).toHaveLength(1);
    button(el, 'Show stroke 1').click();
    expect(button(el, 'Show stroke 1').getAttribute('aria-current')).toBe('true');
    button(el, 'Copy link to stroke 1').click();
    await Promise.resolve();
    expect(copied).toHaveLength(1);
    const url = new URL(copied[0] as string);
    expect(url.searchParams.get('st')).toBe(id);
    expect(url.searchParams.get('v')).toBe('1');
    expect(el.querySelector('[role=status]')?.textContent).toBe('Link to stroke 1 copied');
    expect(button(el, 'Undo').disabled).toBe(true);
    expect(model.strokes()).toHaveLength(1);
  });

  it('hides, erases and undoes from the list', () => {
    const { el, model } = setup();
    const layer = model.ensureLayer('Saltmarsh');
    model.addStroke({ layerId: layer, color: '#4269d0', kind: 'line', coordinates: LINE });
    const show = el.querySelector<HTMLInputElement>('input[aria-label="Show Saltmarsh"]');
    show?.click();
    expect(model.layer(layer)?.visible).toBe(false);
    button(el, 'Show stroke 1').click();
    button(el, 'Erase stroke 1').click();
    expect(model.strokes()).toEqual([]);
    button(el, 'Undo').click();
    expect(model.strokes()).toHaveLength(1);
    // The buttons follow the history: Redo is ready right after an Undo.
    expect(button(el, 'Redo').disabled).toBe(false);
    button(el, 'Redo').click();
    expect(model.strokes()).toEqual([]);
    expect(button(el, 'Redo').disabled).toBe(true);
  });

  it('shows who else is here', () => {
    const { el, announce } = setup();
    expect(el.textContent).toContain('Only you here');
    announce([{ id: 'bob', name: 'Bob Riverbend' }]);
    const chip = el.querySelector('.cw-sketch-person');
    expect(chip?.textContent).toBe('BR');
    expect(chip?.getAttribute('title')).toBe('Bob Riverbend');
    announce([]);
    expect(el.querySelector('.cw-sketch-person')).toBeNull();
  });

  it('keeps a layer name being typed through a redraw, then saves it', () => {
    const { doc, el, model } = setup();
    const layer = model.ensureLayer('Layer 1');
    const input = el.querySelector<HTMLInputElement>(`input[data-layer-name="${layer}"]`);
    input?.focus();
    if (input) input.value = 'Harborl';
    // Somebody else draws: the panel redraws while the name is half typed.
    createSketch(doc, { me: { id: 'bob' } }).addLayer({ name: 'Other' });
    const again = el.querySelector<HTMLInputElement>(`input[data-layer-name="${layer}"]`);
    expect(again?.value).toBe('Harborl');
    expect(document.activeElement).toBe(again);
    if (again) again.value = 'Harborlight';
    again?.dispatchEvent(new Event('change'));
    expect(model.layer(layer)?.name).toBe('Harborlight');
  });

  it('adds a layer and draws on it', () => {
    const { el, model, view } = setup();
    model.ensureLayer();
    button(el, 'Add layer').click();
    expect(model.layers()).toHaveLength(2);
    expect(view.layerId()).toBe(model.layers()[1]?.id);
  });

  it('marks and opens a stroke picked on the map, with its actions', () => {
    const { el, model, view } = setup();
    const layer = model.ensureLayer('Saltmarsh');
    const id = model.addStroke({
      layerId: layer,
      color: '#4269d0',
      kind: 'line',
      coordinates: LINE,
    });
    expect(el.querySelector('[aria-label="Erase stroke 1"]')).toBeNull();
    view.select(id);
    expect(el.querySelector('details')?.open).toBe(true);
    expect(button(el, 'Show stroke 1').getAttribute('aria-current')).toBe('true');
    expect(button(el, 'Erase stroke 1')).toBeTruthy();
  });
});
