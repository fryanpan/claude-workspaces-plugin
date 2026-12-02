/**
 * The host page tells the mock's frame which part of the frame is on the
 * reader's screen.
 *
 * A phone's keyboard shrinks the host page's visual viewport and leaves the
 * frame's own the frame's full size, so the widget inside cannot see it: its
 * phone comment box, fixed to the frame's bottom, stayed under the keyboard
 * on a mock that cannot scroll. A pinch does the same. So this page measures
 * the overlap of its visual viewport and the frame and posts it into the
 * frame, whose widget places its controls inside it (`widget-screen.ts`).
 *
 * Posted to whatever origin the frame holds, as the Comments button's message
 * is: it is where the frame sits on the screen, which names no secret.
 */

/** [left, top, right, bottom] of the frame's visible part, in the frame's
 *  own coordinates. */
export type ViewBox = [number, number, number, number];

interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface Viewport {
  offsetLeft: number;
  offsetTop: number;
  width: number;
  height: number;
}

export function frameView(frame: Rect, vv: Viewport): ViewBox {
  return [
    Math.max(0, vv.offsetLeft - frame.left),
    Math.max(0, vv.offsetTop - frame.top),
    Math.min(frame.width, vv.offsetLeft + vv.width - frame.left),
    Math.min(frame.height, vv.offsetTop + vv.height - frame.top),
  ].map(Math.round) as ViewBox;
}

/** Post the frame's visible part now, and again in the next frame whenever
 *  the visual viewport or the window resizes or moves, or the frame loads a
 *  page, which starts with no view of its own. */
export function tellFrameView(frame: HTMLIFrameElement | null): void {
  const vv = window.visualViewport;
  if (!frame || !vv) return;
  let queued = 0;
  const send = (): void => {
    queued = 0;
    const box = frameView(frame.getBoundingClientRect(), vv);
    frame.contentWindow?.postMessage({ cw: 'view', box }, '*');
  };
  const soon = (): void => {
    queued ||= requestAnimationFrame(send);
  };
  vv.addEventListener('resize', soon);
  vv.addEventListener('scroll', soon);
  window.addEventListener('resize', soon);
  frame.addEventListener('load', soon);
  soon();
}
