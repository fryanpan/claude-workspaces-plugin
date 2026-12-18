// @vitest-environment node
/**
 * Links to a sketch layer or stroke: the keys sit beside a host's own query
 * keys, a link opened before the doc has synced waits for the stroke to
 * arrive and then fits the map to it, and a link to a stroke that never
 * arrives says so.
 */
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  type SketchFocus,
  openFromLink,
  readSketchParams,
  sketchLink,
  writeSketchParams,
} from '../src/sketch-link.ts';
import { createSketch } from '../src/sketch-model.ts';

const LINE: Array<[number, number]> = [
  [-122.43, 37.76],
  [-122.41, 37.77],
];

function focusLog(): SketchFocus & { log: string[] } {
  const log: string[] = [];
  return {
    log,
    fitToStroke: (id) => {
      log.push(`stroke:${id}`);
      return true;
    },
    fitToLayer: (id) => {
      log.push(`layer:${id}`);
      return true;
    },
    select: (id) => log.push(`select:${id}`),
  };
}

describe('sketch links', () => {
  it('keeps the host’s own keys and reads back what it wrote', () => {
    const href = sketchLink('https://harborlight.example/map?v=12&sel=a', {
      layer: 'L1',
      stroke: 'S1',
    });
    const url = new URL(href);
    expect(url.searchParams.get('v')).toBe('12');
    expect(url.searchParams.get('sel')).toBe('a');
    expect(readSketchParams(url.searchParams)).toEqual({ layer: 'L1', stroke: 'S1' });
    writeSketchParams(url.searchParams, { layer: 'L1' });
    expect(url.searchParams.has('st')).toBe(false);
  });

  it('uses the host’s key names, and ignores ids that are not ids', () => {
    const p = new URLSearchParams('layer=ok&stroke=../../x');
    expect(readSketchParams(p, { layer: 'layer', stroke: 'stroke' })).toEqual({ layer: 'ok' });
  });

  it('waits for a linked stroke to sync, then selects it and fits to it', async () => {
    const remote = new Y.Doc();
    const local = new Y.Doc();
    const writer = createSketch(remote, { me: { id: 'alice' } });
    const reader = createSketch(local, { me: { id: 'bob' } });
    const layer = writer.ensureLayer();
    const id = writer.addStroke({
      layerId: layer,
      color: '#4269d0',
      kind: 'line',
      coordinates: LINE,
    });
    const focus = focusLog();
    const opened = openFromLink(reader, focus, new URLSearchParams(`st=${id}`), {
      timeoutMs: 5000,
    });
    expect(focus.log).toEqual([]);
    Y.applyUpdate(local, Y.encodeStateAsUpdate(remote));
    expect(await opened).toBe(true);
    expect(focus.log).toEqual([`select:${id}`, `stroke:${id}`]);
  });

  it('fits to a linked layer', async () => {
    const doc = new Y.Doc();
    const model = createSketch(doc, { me: { id: 'alice' } });
    const layer = model.ensureLayer();
    model.addStroke({ layerId: layer, color: '#4269d0', kind: 'line', coordinates: LINE });
    const focus = focusLog();
    expect(await openFromLink(model, focus, new URLSearchParams(`sk=${layer}`))).toBe(true);
    expect(focus.log).toEqual([`layer:${layer}`]);
  });

  it('resolves false for a stroke that never arrives', async () => {
    const model = createSketch(new Y.Doc(), { me: { id: 'alice' } });
    const focus = focusLog();
    expect(
      await openFromLink(model, focus, new URLSearchParams('st=gone'), { timeoutMs: 30 }),
    ).toBe(false);
    expect(focus.log).toEqual([]);
  });
});
