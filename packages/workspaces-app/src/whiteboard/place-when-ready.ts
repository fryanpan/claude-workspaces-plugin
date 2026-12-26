/**
 * Where the whiteboard's view was asked to go, kept until there is a canvas
 * to move.
 *
 * The page joins the presence room while its canvas is still loading, and a
 * follow or an agent's "show person" is told to the page once. One that came
 * before the canvas is shown when the canvas arrives, the newest of them.
 */
import type { CanvasHandle } from './canvas-island.ts';

type Centring = Pick<CanvasHandle, 'centreOn'>;

export interface PlaceWhenReady {
  show(x: number, y: number): void;
  ready(canvas: Centring): void;
}

export function placeWhenReady(): PlaceWhenReady {
  let canvas = null as Centring | null;
  let wanted = null as { x: number; y: number } | null;
  return {
    show(x, y) {
      if (canvas) canvas.centreOn(x, y);
      else wanted = { x, y };
    },
    ready(c) {
      canvas = c;
      if (wanted) c.centreOn(wanted.x, wanted.y);
      wanted = null;
    },
  };
}
