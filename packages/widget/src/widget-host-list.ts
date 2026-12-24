/**
 * The comment view when the host page around a mock lists the threads itself,
 * in its right panel (`mock-panel-link.ts` carries the messages). Part of
 * `widget-page-list.ts`, in `mockup-live.js` and `mic.js`.
 *
 * Once the host says so the view stays shut: a pin tap is told to the host,
 * and a thread the host picks is shown at its page, spot and pin.
 */
import type { Thread } from '@claude-workspaces/core/types';
import type { FeedbackWidgetEl } from './widget.ts';

/** The bridge's line to the board's bar around a mock (`mock-bridge.ts`). */
export interface HostBar {
  tell(state: { open: boolean; fresh: boolean }): void;
  /** A pin was tapped, for the host's own list. */
  pin?(id: string): void;
}

/** The host page lists the threads in its right panel. */
export const hostLists = (): boolean => (window as { cwHostList?: boolean }).cwHostList === true;

export function followHostList(o: {
  host: HostBar | null;
  /** The thread the view has open, while it is still listed. */
  open(): Thread | null;
  closeView(): void;
  /** Its spot and its pin, on this page. */
  show(t: Thread): void;
  /** Its page, then its spot and its pin. */
  go(id: string): void;
}): void {
  // A view opened before the host said so (a link to a thread taps its pin
  // at load) closes, and its thread goes to the host.
  addEventListener('cw-host-list', () => {
    const t = o.open();
    ((window as any).__tr ??= []).push(`hostlist@${performance.now().toFixed(0)} open=${t?.id}`);
    o.closeView();
    if (!t) return;
    o.show(t);
    o.host?.pin?.(t.id);
  });
  addEventListener('cw-thread', (ev) => {
    if (hostLists()) o.go(String((ev as CustomEvent).detail));
  });
}

/** Scroll the page to a thread's spot, while it stays the open one: at once,
 *  on a phone into the half the sheet leaves showing, and once the spot has a
 *  box, since popstate renders this before the hashchange a page shows its
 *  section on. Each frame for 1.5s. */
export function reachSpot(el: FeedbackWidgetEl, id: string, narrow: boolean): void {
  const until = performance.now() + 1500;
  const reach = (now: number): void => {
    const spot = el.threadPositions.get(id)?.el;
    if (el.activeThread !== id) return;
    if (!spot?.getClientRects().length) return void (now < until && requestAnimationFrame(reach));
    spot.scrollIntoView({ block: narrow ? 'start' : 'center' });
    if (narrow) scrollBy(0, -48);
  };
  requestAnimationFrame(reach);
}
