/**
 * The part of this page that is on the reader's screen, in its own layout
 * coordinates: the visual viewport, cut down to what the host page says is
 * visible of the frame this page is in.
 *
 * A served mock or app runs in a sandboxed frame (`mock-host.ts`). A phone's
 * keyboard and a pinch resize only the top-level visual viewport, so the
 * frame's own `visualViewport` stays the frame's full size while the bottom
 * half of it is under the keyboard; a mock whose body is the frame's height
 * cannot scroll either, so nothing moved and the comment box stayed behind
 * the keyboard. The host posts the visible part (`mock-host-view.ts`), the
 * bridge keeps it as `cwHostView` and fires `cw-view` (`mock-bridge.ts`), and
 * everything that places the widget's controls asks here instead of reading
 * `visualViewport` itself. A page that is not in a mock frame has no
 * `cwHostView`, and gets its visual viewport unchanged.
 */
export interface Screen {
  offsetLeft: number;
  offsetTop: number;
  width: number;
  height: number;
}

export function screenBox(): Screen | null {
  const vv = window.visualViewport;
  const h = (window as { cwHostView?: number[] }).cwHostView;
  if (!vv || !h) return vv;
  const l = Math.max(vv.offsetLeft, h[0] ?? 0);
  const t = Math.max(vv.offsetTop, h[1] ?? 0);
  return {
    offsetLeft: l,
    offsetTop: t,
    width: Math.max(0, Math.min(vv.offsetLeft + vv.width, h[2] ?? 0) - l),
    height: Math.max(0, Math.min(vv.offsetTop + vv.height, h[3] ?? 0) - t),
  };
}
