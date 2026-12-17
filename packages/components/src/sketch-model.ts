/**
 * A shared sketch on a Yjs doc: named layers of highlighter strokes that
 * every page in the room sees, with an undo history of this page's own
 * changes.
 *
 * The doc holds two root maps, `<root>.layers` and `<root>.strokes`, each
 * from a short random id to a plain JSON value. A value is replaced whole,
 * never edited in place, so two pages that change one stroke at once end
 * with one of the two versions, never a mix. Ids are random and never
 * reused, so a link to a stroke keeps working for as long as the stroke
 * exists.
 *
 * This file imports nothing at run time. It reads the doc through the
 * slice of `Y.Doc` it uses, so a page passes the doc its own Yjs made (the
 * app kit's `connectDoc`) and there is one copy of Yjs on the page.
 *
 * Undo and redo are this page's own: each undoes the last change this model
 * made, and only where nobody has changed that layer or stroke since. A
 * change somebody else made in between wins, and that step is skipped.
 */

/** The slice of `Y.Map` used here. */
export interface SketchMap<V> {
  get(key: string): V | undefined;
  set(key: string, value: V): unknown;
  delete(key: string): void;
  has(key: string): boolean;
  forEach(fn: (value: V, key: string) => void): void;
  observe(fn: (event: unknown, tr: unknown) => void): void;
  unobserve(fn: (event: unknown, tr: unknown) => void): void;
}

/** The slice of `Y.Doc` used here. */
export interface SketchDoc {
  getMap<V>(name: string): SketchMap<V>;
  transact(fn: () => void, origin?: unknown): void;
}

export type StrokeKind = 'freehand' | 'line';
/** `[lng, lat]`. */
export type LngLat = [number, number];

export interface SketchLayer {
  id: string;
  name: string;
  visible: boolean;
  /** Lower draws first and lists first. */
  order: number;
  createdBy: string;
  createdAt: number;
}

export interface SketchStroke {
  id: string;
  layerId: string;
  /** `#rrggbb` */
  color: string;
  kind: StrokeKind;
  coordinates: LngLat[];
  createdBy: string;
  /** The author's display name when the stroke was drawn. */
  createdByName?: string;
  createdAt: number;
}

/** A GeoJSON line per stroke, for a map source. */
export interface SketchFeatureCollection {
  type: 'FeatureCollection';
  features: Array<{
    type: 'Feature';
    id: string;
    properties: { id: string; layerId: string; color: string; kind: StrokeKind };
    geometry: { type: 'LineString'; coordinates: LngLat[] };
  }>;
}

/** `[west, south, east, north]`. */
export type Bounds = [number, number, number, number];

/** Five Observable 10 colours a highlighter reads well in, with no red:
 *  blue, yellow, green, purple, pink. */
export const HIGHLIGHTER_OBSERVABLE10_NO_RED: readonly string[] = [
  '#4269d0',
  '#efb118',
  '#3ca951',
  '#a463f2',
  '#ff8ab7',
];

/** The most points one stroke keeps; a longer one is thinned evenly. */
export const MAX_STROKE_POINTS = 2000;
const MAX_NAME = 80;
const ID = /^[A-Za-z0-9_-]{1,32}$/;
const COLOR = /^#[0-9a-fA-F]{6}$/;

export interface SketchOptions {
  /** Who this page is: the author of what it draws. */
  me: { id: string; name?: string };
  /** The two root maps' prefix. Default `sketch`. */
  root?: string;
  now?: () => number;
  newId?: () => string;
  /** Steps of undo kept. Default 100. */
  historyLimit?: number;
}

export interface SketchModel {
  layers(): SketchLayer[];
  layer(id: string): SketchLayer | null;
  /** Strokes in drawing order, in one layer or all. */
  strokes(layerId?: string): SketchStroke[];
  stroke(id: string): SketchStroke | null;
  addLayer(input: { name: string }): string;
  renameLayer(id: string, name: string): void;
  setLayerVisible(id: string, visible: boolean): void;
  /** Delete a layer and every stroke on it, as one undo step. */
  deleteLayer(id: string): void;
  /** The first layer, made (as `name`) if there is none. */
  ensureLayer(name?: string): string;
  /** Add a stroke; returns its id, or null if the input was not a stroke. */
  addStroke(input: {
    layerId: string;
    color: string;
    kind: StrokeKind;
    coordinates: LngLat[];
  }): string | null;
  /** Delete strokes, as one undo step. */
  deleteStrokes(ids: string[]): void;
  undo(): boolean;
  redo(): boolean;
  canUndo(): boolean;
  canRedo(): boolean;
  /** Called after every change, from this page or another. Returns an
   *  unsubscribe. */
  observe(fn: () => void): () => void;
  /** Strokes as GeoJSON, by default only those on visible layers. */
  toFeatureCollection(opts?: {
    layerId?: string;
    includeHidden?: boolean;
  }): SketchFeatureCollection;
  /** The bounds of a stroke or of a layer's strokes, or null. */
  bounds(target: { stroke?: string; layer?: string }): Bounds | null;
  destroy(): void;
}

type Which = 'layers' | 'strokes';
interface Change {
  which: Which;
  key: string;
  before: unknown;
  after: unknown;
}

const randomId = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  const abc = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let out = '';
  for (const b of bytes) out += abc[b % abc.length];
  return out;
};

const round6 = (n: number): number => Math.round(n * 1e6) / 1e6;

/** A stroke's points, checked, rounded to about 0.1 m and thinned to
 *  `MAX_STROKE_POINTS`; null if fewer than two valid points. */
export function cleanCoordinates(raw: unknown): LngLat[] | null {
  if (!Array.isArray(raw)) return null;
  const pts: LngLat[] = [];
  for (const p of raw) {
    if (!Array.isArray(p) || p.length < 2) return null;
    const [lng, lat] = p as [unknown, unknown];
    if (typeof lng !== 'number' || typeof lat !== 'number') return null;
    if (!Number.isFinite(lng) || !Number.isFinite(lat)) return null;
    if (lng < -180 || lng > 180 || lat < -90 || lat > 90) return null;
    const pt: LngLat = [round6(lng), round6(lat)];
    const last = pts[pts.length - 1];
    if (last && last[0] === pt[0] && last[1] === pt[1]) continue;
    pts.push(pt);
  }
  if (pts.length < 2) return null;
  if (pts.length <= MAX_STROKE_POINTS) return pts;
  const step = (pts.length - 1) / (MAX_STROKE_POINTS - 1);
  return Array.from({ length: MAX_STROKE_POINTS }, (_, i) => pts[Math.round(i * step)] as LngLat);
}

function readLayer(id: string, v: unknown): SketchLayer | null {
  // An id goes into selectors and links, so one that is not an id is junk.
  if (!ID.test(id)) return null;
  const l = v as Partial<SketchLayer> | undefined;
  if (!l || typeof l !== 'object' || typeof l.name !== 'string') return null;
  return {
    id,
    name: l.name,
    visible: l.visible !== false,
    order: typeof l.order === 'number' ? l.order : 0,
    createdBy: typeof l.createdBy === 'string' ? l.createdBy : '',
    createdAt: typeof l.createdAt === 'number' ? l.createdAt : 0,
  };
}

function readStroke(id: string, v: unknown): SketchStroke | null {
  const s = v as Partial<SketchStroke> | undefined;
  if (!ID.test(id)) return null;
  if (!s || typeof s !== 'object' || typeof s.layerId !== 'string' || !ID.test(s.layerId))
    return null;
  if (typeof s.color !== 'string' || !COLOR.test(s.color)) return null;
  const coordinates = cleanCoordinates(s.coordinates);
  if (!coordinates) return null;
  return {
    id,
    layerId: s.layerId,
    color: s.color,
    kind: s.kind === 'line' ? 'line' : 'freehand',
    coordinates,
    createdBy: typeof s.createdBy === 'string' ? s.createdBy : '',
    ...(typeof s.createdByName === 'string' ? { createdByName: s.createdByName } : {}),
    createdAt: typeof s.createdAt === 'number' ? s.createdAt : 0,
  };
}

const byOrder = (a: { order: number; id: string }, b: { order: number; id: string }): number =>
  a.order - b.order || a.id.localeCompare(b.id);
const byTime = (a: SketchStroke, b: SketchStroke): number =>
  a.createdAt - b.createdAt || a.id.localeCompare(b.id);

function extend(b: Bounds | null, pts: LngLat[]): Bounds | null {
  let out = b;
  for (const [x, y] of pts) {
    out = out
      ? [Math.min(out[0], x), Math.min(out[1], y), Math.max(out[2], x), Math.max(out[3], y)]
      : [x, y, x, y];
  }
  return out;
}

export function createSketch(doc: SketchDoc, opts: SketchOptions): SketchModel {
  const root = opts.root ?? 'sketch';
  const maps: Record<Which, SketchMap<unknown>> = {
    layers: doc.getMap<unknown>(`${root}.layers`),
    strokes: doc.getMap<unknown>(`${root}.strokes`),
  };
  const now = opts.now ?? Date.now;
  const newId = opts.newId ?? randomId;
  const limit = opts.historyLimit ?? 100;
  const origin = { sketch: root };
  const undoStack: Change[][] = [];
  const redoStack: Change[][] = [];
  const listeners = new Set<() => void>();

  const notify = (): void => {
    for (const fn of listeners) {
      try {
        fn();
      } catch {
        // One listener failing does not stop the rest hearing.
      }
    }
  };
  const observer = (): void => notify();
  maps.layers.observe(observer);
  maps.strokes.observe(observer);

  const put = (which: Which, key: string, value: unknown): void => {
    if (value === undefined) maps[which].delete(key);
    else maps[which].set(key, value);
  };

  /** Apply a step and record it for undo. */
  const commit = (changes: Change[]): void => {
    if (changes.length === 0) return;
    doc.transact(() => {
      for (const c of changes) put(c.which, c.key, c.after);
    }, origin);
    undoStack.push(changes);
    if (undoStack.length > limit) undoStack.shift();
    redoStack.length = 0;
    notify();
  };

  /** Move a step from one stack to the other, applying `to` where the
   *  current value is still `from`. */
  const replay = (from: Change[][], to: Change[][], dir: 'undo' | 'redo'): boolean => {
    const step = from.pop();
    if (!step) return false;
    const applied: Change[] = [];
    doc.transact(() => {
      for (const c of dir === 'undo' ? [...step].reverse() : step) {
        const expect = dir === 'undo' ? c.after : c.before;
        const target = dir === 'undo' ? c.before : c.after;
        if (maps[c.which].get(c.key) !== expect) continue;
        // Never remove a layer that still holds strokes this step leaves in
        // place (someone else's, drawn since): they would be orphaned.
        if (c.which === 'layers' && target === undefined && holdsStrokes(c.key)) continue;
        // Never put back a stroke whose layer is gone (deleted by someone
        // else since): it would sit in the doc on no layer.
        if (c.which === 'strokes' && target !== undefined && !layerOf(target)) continue;
        put(c.which, c.key, target);
        applied.push(c);
      }
    }, origin);
    // Only what was applied can be replayed the other way: the rest belongs
    // to whoever changed it since, and replaying it would overwrite them.
    if (applied.length > 0) to.push(dir === 'undo' ? applied.reverse() : applied);
    // Observers already ran inside the transaction, before the stacks
    // moved; tell them again so an Undo or Redo button sees the new state.
    notify();
    return applied.length > 0;
  };

  /** Whether a stroke value's layer is in the doc as it stands. */
  const layerOf = (value: unknown): boolean => {
    const layerId = (value as { layerId?: unknown } | null)?.layerId;
    return typeof layerId === 'string' && maps.layers.has(layerId);
  };

  /** Whether any stroke, in the doc as it stands, is on `layerId`. */
  const holdsStrokes = (layerId: string): boolean => {
    let found = false;
    maps.strokes.forEach((v) => {
      if (!found && (v as { layerId?: unknown } | null)?.layerId === layerId) found = true;
    });
    return found;
  };

  const layer = (id: string): SketchLayer | null => readLayer(id, maps.layers.get(id));
  /** A stroke whose layer is gone (deleted while it was in flight from
   *  another page) is treated as deleted: it is in no list, on no map, and
   *  no link opens it. */
  const stroke = (id: string): SketchStroke | null => {
    const s = readStroke(id, maps.strokes.get(id));
    return s && maps.layers.has(s.layerId) ? s : null;
  };

  const layers = (): SketchLayer[] => {
    const out: SketchLayer[] = [];
    maps.layers.forEach((v, k) => {
      const l = readLayer(k, v);
      if (l) out.push(l);
    });
    return out.sort(byOrder);
  };

  const strokes = (layerId?: string): SketchStroke[] => {
    const out: SketchStroke[] = [];
    maps.strokes.forEach((v, k) => {
      const s = readStroke(k, v);
      if (!s || !maps.layers.has(s.layerId)) return;
      if (layerId === undefined || s.layerId === layerId) out.push(s);
    });
    return out.sort(byTime);
  };

  const addLayer = ({ name }: { name: string }): string => {
    const id = newId();
    const order = layers().reduce((m, l) => Math.max(m, l.order + 1), 0);
    const value = {
      name: name.trim().slice(0, MAX_NAME) || 'Layer',
      visible: true,
      order,
      createdBy: opts.me.id,
      createdAt: now(),
    };
    commit([{ which: 'layers', key: id, before: undefined, after: value }]);
    return id;
  };

  /** Replace a layer's value with `patch` laid over it. */
  const patchLayer = (id: string, patch: Record<string, unknown>): void => {
    const before = maps.layers.get(id);
    if (!before || typeof before !== 'object') return;
    commit([{ which: 'layers', key: id, before, after: { ...before, ...patch } }]);
  };

  const model: SketchModel = {
    layers,
    layer,
    strokes,
    stroke,
    addLayer,
    renameLayer(id, name) {
      const clean = name.trim().slice(0, MAX_NAME);
      if (clean) patchLayer(id, { name: clean });
    },
    setLayerVisible(id, visible) {
      patchLayer(id, { visible });
    },
    deleteLayer(id) {
      const before = maps.layers.get(id);
      if (before === undefined) return;
      const changes: Change[] = strokes(id).map((s) => ({
        which: 'strokes',
        key: s.id,
        before: maps.strokes.get(s.id),
        after: undefined,
      }));
      changes.push({ which: 'layers', key: id, before, after: undefined });
      commit(changes);
    },
    ensureLayer(name = 'Sketch') {
      return layers()[0]?.id ?? addLayer({ name });
    },
    addStroke(input) {
      if (!ID.test(input.layerId) || !COLOR.test(input.color)) return null;
      if (!maps.layers.has(input.layerId)) return null;
      const coordinates = cleanCoordinates(input.coordinates);
      if (!coordinates) return null;
      const id = newId();
      const value = {
        layerId: input.layerId,
        color: input.color.toLowerCase(),
        kind: input.kind === 'line' ? 'line' : 'freehand',
        coordinates,
        createdBy: opts.me.id,
        ...(opts.me.name ? { createdByName: opts.me.name } : {}),
        createdAt: now(),
      };
      commit([{ which: 'strokes', key: id, before: undefined, after: value }]);
      return id;
    },
    deleteStrokes(ids) {
      const changes: Change[] = [];
      for (const id of new Set(ids)) {
        const before = maps.strokes.get(id);
        if (before !== undefined)
          changes.push({ which: 'strokes', key: id, before, after: undefined });
      }
      commit(changes);
    },
    undo: () => replay(undoStack, redoStack, 'undo'),
    redo: () => replay(redoStack, undoStack, 'redo'),
    canUndo: () => undoStack.length > 0,
    canRedo: () => redoStack.length > 0,
    observe(fn) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    toFeatureCollection(o = {}) {
      const shown = new Set(
        layers()
          .filter((l) => o.includeHidden || l.visible)
          .map((l) => l.id),
      );
      const features = strokes(o.layerId)
        .filter((s) => shown.has(s.layerId))
        .map((s) => ({
          type: 'Feature' as const,
          id: s.id,
          properties: { id: s.id, layerId: s.layerId, color: s.color, kind: s.kind },
          geometry: { type: 'LineString' as const, coordinates: s.coordinates },
        }));
      return { type: 'FeatureCollection', features };
    },
    bounds(target) {
      if (target.stroke) {
        const s = stroke(target.stroke);
        return s ? extend(null, s.coordinates) : null;
      }
      if (target.layer) {
        let b: Bounds | null = null;
        for (const s of strokes(target.layer)) b = extend(b, s.coordinates);
        return b;
      }
      return null;
    },
    destroy() {
      maps.layers.unobserve(observer);
      maps.strokes.unobserve(observer);
      listeners.clear();
    },
  };
  return model;
}
