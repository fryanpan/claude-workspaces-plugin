/**
 * A shared sketch drawn on a MapLibre map: everyone's strokes as wide,
 * half-transparent highlighter lines, and this page's tools to add and
 * erase its own.
 *
 * Drawing is Terra Draw's (with its MapLibre adapter): a freehand stroke
 * follows a press and drag; a straight line is clicked point by point and
 * finished on its last point or Enter. Terra Draw only holds the stroke
 * being drawn. When it finishes, the stroke is written to the sketch model
 * and dropped from Terra Draw, and the map draws it from the model like
 * everyone else's, so a stroke looks the same on every page.
 *
 * The eraser is a tap or click: it deletes the topmost stroke within a few
 * pixels of the pointer. Undo and redo are the model's, and only touch
 * this page's own changes.
 *
 * While a drawing tool or the eraser is on, the map's own mouse and touch
 * handlers are held off (Terra Draw listens to pointer events, which
 * MapLibre does not use), so a pen stroke neither pans the map nor fires
 * the host page's own click handlers. Only presses on the map itself are
 * held: its buttons (zoom, full screen) and popups keep working. With
 * `pickOnClick`, a click on a stroke with the move tool selects it.
 *
 * The map is the host's, already loaded: this module never imports
 * MapLibre, so the host's copy is the only one on the page. Terra Draw is
 * bundled in. A host that wants another drawing library, or a test, passes
 * `createDraw`.
 */
import { TerraDraw, TerraDrawFreehandLineStringMode, TerraDrawLineStringMode } from 'terra-draw';
import { TerraDrawMapLibreGLAdapter } from 'terra-draw-maplibre-gl-adapter';
import {
  type Bounds,
  HIGHLIGHTER_OBSERVABLE10_NO_RED,
  type LngLat,
  type SketchModel,
  type StrokeKind,
} from './sketch-model.ts';

export type SketchTool = 'pan' | 'freehand' | 'line' | 'eraser';

type Handler = (ev: { point: { x: number; y: number } }) => void;

/** The slice of a MapLibre `Map` used here. */
export interface SketchMapLike {
  addSource(id: string, source: unknown): unknown;
  getSource(id: string): unknown;
  removeSource(id: string): unknown;
  addLayer(layer: unknown, beforeId?: string): unknown;
  getLayer(id: string): unknown;
  removeLayer(id: string): unknown;
  setFilter(layerId: string, filter: unknown): unknown;
  on(type: string, fn: Handler): unknown;
  off(type: string, fn: Handler): unknown;
  fitBounds(bounds: [[number, number], [number, number]], opts?: unknown): unknown;
  queryRenderedFeatures(
    geometry: [[number, number], [number, number]],
    opts: { layers: string[] },
  ): Array<{ properties?: Record<string, unknown> | null }>;
  getCanvas(): { style: { cursor: string } };
  /** The element that holds the map's canvas, beside its controls and
   *  popups. Presses inside it are held off the map while drawing. */
  getCanvasContainer?(): SketchEventTarget;
  /** The map's container element, used when there is no
   *  `getCanvasContainer`; its controls are then held off too. With
   *  neither, nothing is held off and the eraser works through `click`. */
  getContainer?(): SketchEventTarget;
}

/** The slice of a DOM element used to hold the map's handlers off. */
export interface SketchEventTarget {
  addEventListener(type: string, fn: (e: SketchDomEvent) => void, opts: { capture: true }): void;
  removeEventListener(type: string, fn: (e: SketchDomEvent) => void, opts: { capture: true }): void;
  getBoundingClientRect(): { left: number; top: number };
}

export interface SketchDomEvent {
  type: string;
  clientX?: number;
  clientY?: number;
  stopPropagation(): void;
}

/** Mouse and touch events MapLibre listens to; held off while drawing. */
const MAP_EVENTS = [
  'mousedown',
  'mouseup',
  'click',
  'dblclick',
  'touchstart',
  'touchmove',
  'touchend',
  'contextmenu',
];

/** The slice of Terra Draw used here. */
export interface SketchDraw {
  start(): void;
  stop(): void;
  setMode(mode: string): void;
  on(event: 'finish', fn: (id: string | number, ctx: { action: string }) => void): void;
  getSnapshotFeature(
    id: string | number,
  ): { geometry: { type: string; coordinates: unknown } } | undefined;
  removeFeatures(ids: Array<string | number>): void;
  updateModeOptions(mode: string, options: { styles: Record<string, unknown> }): void;
  /** Ready the tool for the next stroke at once. Called after each one. */
  rearm?(): void;
}

/** Terra Draw mode names this module registers. */
export const DRAW_MODES = { freehand: 'cw-freehand', line: 'cw-line', pan: 'static' } as const;

export interface SketchViewOptions {
  /** Highlighter colours. Default `HIGHLIGHTER_OBSERVABLE10_NO_RED`. */
  palette?: readonly string[];
  /** Starting colour; default the palette's first. */
  color?: string;
  /** Layer new strokes go on; default the model's first, made if none. */
  layerId?: string;
  tool?: SketchTool;
  /** Draw everyone's strokes but offer no tools. */
  readOnly?: boolean;
  /** Line width in pixels. Default 8. */
  width?: number;
  /** Line opacity. Default 0.5, a highlighter. */
  opacity?: number;
  /** A solid edge drawn under every stroke, so a pale highlighter still
   *  stands out against a pale basemap. Default none. */
  casing?: { color: string; width?: number; opacity?: number };
  /** Select a stroke clicked with the move tool. Default false. */
  pickOnClick?: boolean;
  /** Prefix for the map's source and layer ids. Default `cw-sketch`. */
  idPrefix?: string;
  /** Pixels around the pointer the eraser reaches. Default 8. */
  eraserRadius?: number;
  /** Padding for `fitTo*`, in pixels. Default 48. */
  fitPadding?: number;
  /** Build the drawing tool. Default: Terra Draw with its MapLibre adapter. */
  createDraw?: (map: SketchMapLike, styles: Record<string, unknown>) => SketchDraw;
}

export interface SketchView {
  tool(): SketchTool;
  setTool(tool: SketchTool): void;
  color(): string;
  setColor(color: string): void;
  /** The layer new strokes go on; '' until the sketch has one (the first
   *  stroke makes it). */
  layerId(): string;
  setActiveLayer(id: string): void;
  /** Outline one stroke, as a link to it does; null clears. */
  select(strokeId: string | null): void;
  selected(): string | null;
  fitToStroke(id: string): boolean;
  fitToLayer(id: string): boolean;
  /** Called when the tool, colour, layer or selection changes. */
  onChange(fn: () => void): () => void;
  destroy(): void;
}

function defaultDraw(map: SketchMapLike, styles: Record<string, unknown>): SketchDraw {
  const adapter = new TerraDrawMapLibreGLAdapter({ map, prefixId: 'cw-sketch-draw' });
  const freehand = new TerraDrawFreehandLineStringMode({
    modeName: DRAW_MODES.freehand,
    drawInteraction: 'click-drag',
    // biome-ignore lint/suspicious/noExplicitAny: Terra Draw's styling type is a mapped union.
    styles: styles as any,
  });
  const draw = new TerraDraw({
    adapter,
    modes: [
      freehand,
      // biome-ignore lint/suspicious/noExplicitAny: as above.
      new TerraDrawLineStringMode({ modeName: DRAW_MODES.line, styles: styles as any }),
    ],
  });
  // Terra Draw's freehand mode ignores a new drag for 500 ms after one ends
  // (terra-draw 1.41, `preventNewFeature`), so a quick second stroke, as in
  // hatching or dashes, was silently dropped. The stroke is already out of
  // Terra Draw by then, so the tool is ready again at once.
  return Object.assign(draw as unknown as SketchDraw, {
    rearm: () => {
      (freehand as unknown as { preventNewFeature: boolean }).preventNewFeature = false;
    },
  });
}

export function mountSketch(
  map: SketchMapLike,
  model: SketchModel,
  opts: SketchViewOptions = {},
): SketchView {
  const palette = opts.palette?.length ? opts.palette : HIGHLIGHTER_OBSERVABLE10_NO_RED;
  const width = opts.width ?? 8;
  const opacity = opts.opacity ?? 0.5;
  const prefix = opts.idPrefix ?? 'cw-sketch';
  const SOURCE = prefix;
  const LINES = `${prefix}-lines`;
  const CASING = `${prefix}-selected-casing`;
  const EDGE = `${prefix}-edge`;
  const SELECTED = `${prefix}-selected`;
  const radius = opts.eraserRadius ?? 8;
  const padding = opts.fitPadding ?? 48;
  const readOnly = opts.readOnly === true;

  let color = opts.color ?? (palette[0] as string);
  let layerId = opts.layerId ?? '';
  let tool: SketchTool = readOnly ? 'pan' : (opts.tool ?? 'pan');
  let selectedId: string | null = null;
  const listeners = new Set<() => void>();
  const changed = (): void => {
    for (const fn of listeners) {
      try {
        fn();
      } catch {
        // One listener failing does not stop the rest hearing.
      }
    }
  };

  const drawStyles = (): Record<string, unknown> => ({
    lineStringColor: color,
    lineStringWidth: width,
    lineStringOpacity: opacity,
    closingPointColor: color,
    closingPointWidth: 4,
    closingPointOutlineColor: '#ffffff',
    closingPointOutlineWidth: 1,
    coordinatePointColor: color,
    coordinatePointWidth: 0,
  });

  const selectFilter = (): unknown => ['==', ['get', 'id'], selectedId ?? ''];

  const ensureLayers = (): void => {
    if (!map.getSource(SOURCE)) {
      map.addSource(SOURCE, { type: 'geojson', data: model.toFeatureCollection() });
    }
    if (opts.casing && !map.getLayer(EDGE)) {
      map.addLayer({
        id: EDGE,
        type: 'line',
        source: SOURCE,
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': opts.casing.color,
          'line-width': opts.casing.width ?? 1.5,
          'line-opacity': opts.casing.opacity ?? 1,
          'line-gap-width': width,
        },
      });
    }
    if (!map.getLayer(LINES)) {
      map.addLayer({
        id: LINES,
        type: 'line',
        source: SOURCE,
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': ['get', 'color'], 'line-width': width, 'line-opacity': opacity },
      });
    }
    if (!map.getLayer(CASING)) {
      map.addLayer({
        id: CASING,
        type: 'line',
        source: SOURCE,
        filter: selectFilter(),
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': '#ffffff', 'line-width': width + 6, 'line-opacity': 0.9 },
      });
    }
    if (!map.getLayer(SELECTED)) {
      map.addLayer({
        id: SELECTED,
        type: 'line',
        source: SOURCE,
        filter: selectFilter(),
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': ['get', 'color'], 'line-width': width, 'line-opacity': 0.9 },
      });
    }
  };

  const render = (): void => {
    ensureLayers();
    const src = map.getSource(SOURCE) as { setData?: (d: unknown) => void } | undefined;
    src?.setData?.(model.toFeatureCollection());
  };

  const activeLayer = (): string => {
    if (!layerId || !model.layer(layerId)) layerId = model.ensureLayer();
    return layerId;
  };

  render();
  const stopObserving = model.observe(render);
  // A new style drops the host's sources and layers, ours among them.
  const onStyle: Handler = () => {
    if (!map.getSource(SOURCE)) render();
  };
  map.on('styledata', onStyle);

  let draw: SketchDraw | null = null;
  if (!readOnly) {
    draw = (opts.createDraw ?? defaultDraw)(map, drawStyles());
    draw.start();
    draw.on('finish', (id, ctx) => {
      if (ctx.action !== 'draw' || !draw) return;
      const feature = draw.getSnapshotFeature(id);
      draw.removeFeatures([id]);
      draw.rearm?.();
      if (feature?.geometry.type !== 'LineString') return;
      const kind: StrokeKind = tool === 'line' ? 'line' : 'freehand';
      model.addStroke({
        layerId: activeLayer(),
        color,
        kind,
        coordinates: feature.geometry.coordinates as LngLat[],
      });
    });
  }

  const strokeAt = (x: number, y: number): string | null => {
    const hits = map.queryRenderedFeatures(
      [
        [x - radius, y - radius],
        [x + radius, y + radius],
      ],
      { layers: [LINES] },
    );
    const id = hits.map((h) => h.properties?.id).find((v) => typeof v === 'string');
    return typeof id === 'string' ? id : null;
  };
  const erase = (x: number, y: number): void => {
    const id = strokeAt(x, y);
    if (!id) return;
    model.deleteStrokes([id]);
    if (selectedId === id) view.select(null);
  };

  const surface = map.getCanvasContainer?.() ?? map.getContainer?.() ?? null;
  const onClick: Handler = (ev) => {
    if (tool === 'eraser' && !surface) erase(ev.point.x, ev.point.y);
    else if (tool === 'pan' && opts.pickOnClick) {
      const id = strokeAt(ev.point.x, ev.point.y);
      if (id) view.select(id);
    }
  };
  map.on('click', onClick);

  // Hold the map's own handlers off while a tool other than move is on.
  const hold = (e: SketchDomEvent): void => {
    if (tool === 'pan' || readOnly) return;
    e.stopPropagation();
    if (tool === 'eraser' && e.type === 'click' && surface) {
      const r = surface.getBoundingClientRect();
      erase((e.clientX ?? 0) - r.left, (e.clientY ?? 0) - r.top);
    }
  };
  if (surface) {
    for (const t of MAP_EVENTS) surface.addEventListener(t, hold, { capture: true });
  }

  const applyTool = (): void => {
    draw?.setMode(tool === 'freehand' || tool === 'line' ? DRAW_MODES[tool] : DRAW_MODES.pan);
    map.getCanvas().style.cursor = tool === 'pan' ? '' : 'crosshair';
  };
  applyTool();

  const fit = (b: Bounds | null): boolean => {
    if (!b) return false;
    map.fitBounds(
      [
        [b[0], b[1]],
        [b[2], b[3]],
      ],
      { padding, maxZoom: 18, duration: 0 },
    );
    return true;
  };

  const view: SketchView = {
    tool: () => tool,
    setTool(next) {
      if (readOnly || next === tool) return;
      tool = next;
      applyTool();
      changed();
    },
    color: () => color,
    setColor(next) {
      if (!/^#[0-9a-fA-F]{6}$/.test(next) || next === color) return;
      color = next;
      for (const mode of [DRAW_MODES.freehand, DRAW_MODES.line]) {
        draw?.updateModeOptions(mode, { styles: drawStyles() });
      }
      changed();
    },
    layerId: () => (layerId && model.layer(layerId) ? layerId : (model.layers()[0]?.id ?? '')),
    setActiveLayer(id) {
      if (!model.layer(id) || id === layerId) return;
      layerId = id;
      changed();
    },
    select(strokeId) {
      selectedId = strokeId;
      ensureLayers();
      map.setFilter(CASING, selectFilter());
      map.setFilter(SELECTED, selectFilter());
      changed();
    },
    selected: () => selectedId,
    fitToStroke: (id) => fit(model.bounds({ stroke: id })),
    fitToLayer: (id) => fit(model.bounds({ layer: id })),
    onChange(fn) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    destroy() {
      stopObserving();
      map.off('click', onClick);
      if (surface) {
        for (const t of MAP_EVENTS) surface.removeEventListener(t, hold, { capture: true });
      }
      map.off('styledata', onStyle);
      draw?.stop();
      draw = null;
      for (const id of [SELECTED, CASING, LINES, EDGE]) if (map.getLayer(id)) map.removeLayer(id);
      if (map.getSource(SOURCE)) map.removeSource(SOURCE);
      map.getCanvas().style.cursor = '';
      listeners.clear();
    },
  };
  return view;
}
