/**
 * The host page's end of the line to a mock's or an app's frame, for the
 * comments listed in the right panel (`frame-comments.ts`). The frame's end
 * is `packages/widget/src/mock-panel-link.ts`.
 *
 * The host says it lists the threads (`host-list`) as soon as the panel is up
 * and again each time the frame loads a page (the bridge's `frame-start`), so
 * the frame keeps its own comment view shut. A thread picked here is sent to
 * the frame (`thread`), which rings its pin; a pin tapped there comes back
 * (`pin`) and the panel selects its thread.
 *
 * Only the frame this page holds is heard, and only from the origin it was
 * loaded at: the opaque origin (`null`) when its sandbox grants none, else
 * the frame hostname's (`frame-host.ts` on the server). Ids and nothing else
 * cross, checked against the server's thread-id shape.
 */

/** A thread id as the server makes them, and nothing longer. */
const THREAD_ID = /^[A-Za-z0-9:_.~-]{1,200}$/;

export interface FrameThreadLink {
  /** Tell the frame this page lists its threads, now and on each page it
   *  loads, until `release`. */
  claim(): void;
  /** Tell the frame this page no longer lists them: its own view is back. */
  release(): void;
  /** A thread was picked in the panel: ring its pin in the frame. */
  pick(id: string): void;
  stop(): void;
}

/** The origin a message from `frame` arrives with, or null before it has an
 *  address. */
export function frameOrigin(frame: HTMLIFrameElement): string | null {
  if (!frame.src) return null;
  if (!frame.sandbox.contains('allow-same-origin')) return 'null';
  try {
    return new URL(frame.src, frame.ownerDocument.baseURI).origin;
  } catch {
    return null;
  }
}

export function linkFrameThreads(o: {
  win: Pick<Window, 'addEventListener' | 'removeEventListener'>;
  frame: () => HTMLIFrameElement | null;
  /** A pin was tapped in the frame. */
  onPin: (id: string) => void;
}): FrameThreadLink {
  const send = (msg: Record<string, unknown>): void => {
    const frame = o.frame();
    const origin = frame ? frameOrigin(frame) : null;
    // An opaque origin can only be posted to as any origin; the message names
    // an id and no secret.
    if (frame && origin) frame.contentWindow?.postMessage(msg, origin === 'null' ? '*' : origin);
  };
  const heard = (ev: MessageEvent): void => {
    const frame = o.frame();
    if (!frame || ev.source !== frame.contentWindow || ev.origin !== frameOrigin(frame)) return;
    const d = ev.data as { cw?: unknown; thread?: unknown } | null;
    if (d?.cw === 'frame-start') {
      if (claimed) send({ cw: 'host-list' });
    } else if (d?.cw === 'pin' && typeof d.thread === 'string' && THREAD_ID.test(d.thread)) {
      o.onPin(d.thread);
    }
  };
  let claimed = false;
  o.win.addEventListener('message', heard);
  return {
    claim: () => {
      claimed = true;
      send({ cw: 'host-list' });
    },
    release: () => {
      if (!claimed) return;
      claimed = false;
      send({ cw: 'host-unlist' });
    },
    pick: (id) => {
      if (THREAD_ID.test(id)) send({ cw: 'thread', id });
    },
    stop: () => o.win.removeEventListener('message', heard),
  };
}
