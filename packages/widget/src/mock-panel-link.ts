/**
 * The frame's end of the line to the comment list in the host page's right
 * panel (`right-panel/frame-comments.ts` in the app). Part of
 * `mock-bridge.ts`, and imported only by it.
 *
 * A member's host page lists the mock's threads in its own panel, so the
 * frame stops opening its comment view: the host says so once the panel is
 * up (`host-list`) until it takes the panel down (`host-unlist`), and from then on a pin tap is told to the host (`pin`),
 * which selects the thread there. A thread tapped in the panel comes the
 * other way (`thread`), and the page list rings its pin and scrolls to it
 * (`widget-page-list.ts`). A share visitor's host page has no panel and never
 * says `host-list`, so the frame keeps its own view there.
 *
 * Only the window that holds this frame, at the board's origin, is heard.
 * Ids and nothing else cross, in either direction.
 */

/** What the bridge hands the page list, beside its `tell`. */
export interface PanelLink {
  /** A pin was tapped: the host selects its thread. */
  pin(id: string): void;
}

/** A thread id as the server makes them, and nothing longer. */
const THREAD_ID = /^[A-Za-z0-9:_.~-]{1,200}$/;

export function linkHostPanel(
  window: Window & typeof globalThis,
  boardOrigin: string,
  post: (msg: Record<string, unknown>) => void,
): PanelLink {
  window.addEventListener('message', (ev) => {
    if (ev.source !== window.parent || ev.origin !== boardOrigin) return;
    const d = ev.data as { cw?: unknown; id?: unknown } | null;
    if (d?.cw === 'host-list') {
      (window as unknown as { cwHostList: boolean }).cwHostList = true;
      window.dispatchEvent(new Event('cw-host-list'));
    } else if (d?.cw === 'host-unlist') {
      (window as unknown as { cwHostList: boolean }).cwHostList = false;
    } else if (d?.cw === 'thread' && typeof d.id === 'string' && THREAD_ID.test(d.id)) {
      window.dispatchEvent(new CustomEvent('cw-thread', { detail: d.id }));
    }
  });
  return {
    pin: (id) => {
      if (THREAD_ID.test(id)) post({ cw: 'pin', thread: id });
    },
  };
}
