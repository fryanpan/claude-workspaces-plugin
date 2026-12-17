/**
 * Links to one sketch layer or one stroke: two query parameters on the
 * page's own address, `sk` (layer) and `st` (stroke) by default, so a host
 * that keeps other view state in its query (a selected place, a zoom) keeps
 * it beside them. The key names are the host's to change.
 *
 * `openFromLink` waits for the linked stroke or layer to arrive (a page that
 * just opened has not synced yet), then fits the map to it and selects it.
 * It gives up after `timeoutMs`, and says whether it found the target, so a
 * host can tell the reader a link points at something since erased.
 */
import type { SketchModel } from './sketch-model.ts';

export interface SketchKeys {
  layer: string;
  stroke: string;
}

export const SKETCH_KEYS: Readonly<SketchKeys> = { layer: 'sk', stroke: 'st' };

/** What a link points at. */
export interface SketchTarget {
  layer?: string;
  stroke?: string;
}

const ID = /^[A-Za-z0-9_-]{1,32}$/;

/** The target in `params`; ids that are not ids are ignored. */
export function readSketchParams(
  params: URLSearchParams,
  keys: SketchKeys = SKETCH_KEYS,
): SketchTarget {
  const out: SketchTarget = {};
  const layer = params.get(keys.layer);
  const stroke = params.get(keys.stroke);
  if (layer && ID.test(layer)) out.layer = layer;
  if (stroke && ID.test(stroke)) out.stroke = stroke;
  return out;
}

/** Set `target` on `params`, removing a key the target does not name.
 *  Returns `params`. */
export function writeSketchParams(
  params: URLSearchParams,
  target: SketchTarget,
  keys: SketchKeys = SKETCH_KEYS,
): URLSearchParams {
  if (target.layer && ID.test(target.layer)) params.set(keys.layer, target.layer);
  else params.delete(keys.layer);
  if (target.stroke && ID.test(target.stroke)) params.set(keys.stroke, target.stroke);
  else params.delete(keys.stroke);
  return params;
}

/** `href` with `target` written into its query, keeping everything else. */
export function sketchLink(
  href: string,
  target: SketchTarget,
  keys: SketchKeys = SKETCH_KEYS,
): string {
  const url = new URL(href);
  writeSketchParams(url.searchParams, target, keys);
  return url.toString();
}

/** What `openFromLink` moves: `mountSketch`'s handle has these. */
export interface SketchFocus {
  fitToStroke(id: string): boolean;
  fitToLayer(id: string): boolean;
  select(strokeId: string | null): void;
}

/**
 * Fit the map to the stroke (or else the layer) `params` names, once the
 * model holds it. Resolves `true` when it did, `false` if there was no
 * target or it had not arrived within `timeoutMs`.
 */
export function openFromLink(
  model: SketchModel,
  focus: SketchFocus,
  params: URLSearchParams,
  opts: { keys?: SketchKeys; timeoutMs?: number } = {},
): Promise<boolean> {
  const target = readSketchParams(params, opts.keys);
  if (!target.stroke && !target.layer) return Promise.resolve(false);
  const tryOpen = (): boolean => {
    // `model.stroke` is null for a stroke whose layer is gone.
    if (target.stroke && model.stroke(target.stroke)) {
      focus.select(target.stroke);
      return focus.fitToStroke(target.stroke);
    }
    if (
      !target.stroke &&
      target.layer &&
      model.layer(target.layer) &&
      model.strokes(target.layer).length > 0
    ) {
      return focus.fitToLayer(target.layer);
    }
    return false;
  };
  if (tryOpen()) return Promise.resolve(true);
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok: boolean): void => {
      if (done) return;
      done = true;
      stop();
      clearTimeout(timer);
      resolve(ok);
    };
    const stop = model.observe(() => {
      if (tryOpen()) finish(true);
    });
    const timer = setTimeout(() => finish(false), opts.timeoutMs ?? 10_000);
  });
}
