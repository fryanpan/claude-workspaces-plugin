/**
 * The board's presence strip: the plain circles at once, then the Web Awesome
 * ones in their place when their chunk has loaded.
 *
 * The Web Awesome strip is an `import()`, so the board does not wait for it,
 * and a chunk that fails to load leaves the plain strip working. The entry
 * passes that import in (`board-entry.ts`), as it does the widget's. Both strips
 * read the same `presenceData` signal and take the same handlers, so the
 * change keeps who is shown and who is followed; only the circles are rebuilt.
 */
import { type PresenceHandlers, mountPresenceIsland } from './presence-island.tsx';

export interface WaStrip {
  mountWaPresenceIsland: (host: HTMLElement, handlers: PresenceHandlers) => () => void;
  showWaToast?: (message: string) => void;
  removeWaToast?: () => void;
}

/** The Web Awesome toast while the Web Awesome strip is drawn, else null. */
let waToast: ((message: string) => void) | null = null;

/**
 * Show one of the strip's toasts, such as "Stopped following", in the face
 * the strip is drawn in: a `<wa-toast>` beside the Web Awesome strip,
 * `fallback` (the board's own toast) beside the plain one.
 */
export function stripToast(message: string, fallback: (message: string) => void): void {
  if (waToast) waToast(message);
  else fallback(message);
}

/** Mount the compact strip in `host`. Returns what unmounts it. Without
 *  `load` the strip stays plain. */
export function mountBoardPresence(
  host: HTMLElement,
  handlers: PresenceHandlers,
  load?: () => Promise<WaStrip>,
): () => void {
  let dispose = mountPresenceIsland(host, handlers, { compact: true });
  let gone = false;
  load?.().then(
    (m) => {
      if (gone) return;
      dispose();
      const unmount = m.mountWaPresenceIsland(host, handlers);
      dispose = () => {
        unmount();
        m.removeWaToast?.();
      };
      waToast = m.showWaToast ?? null;
    },
    (err) => console.error('[presence] the Web Awesome strip did not load:', err),
  );
  return () => {
    gone = true;
    waToast = null;
    dispose();
  };
}
