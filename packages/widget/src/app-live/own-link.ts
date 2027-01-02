/**
 * Whether an app's page has a connection of its own to its app, as a page
 * served by Vite has. Such a page is told of its changes by its own dev
 * server, so `app-live.js` leaves it alone.
 *
 * The bridge (`mock-bridge.ts`) opens every socket and stream the page asks
 * for, so it sees this first and says it on the window. What the connection
 * is for cannot be told from here: one that only carries data counts too.
 */

const APP_DOOR = /^\/workspaces\/[^/]+\/apps\/[^/]+\//;
/** The parameter on this page's own change stream (`PAGE_WATCH_PARAM` on the server). */
const WATCH = 'cw-watch';

export const OWN_LINK_EVENT = 'cw-own-link';
type Marked = Window & { cwOwnLink?: boolean };

/** The page opened a socket or a stream at `u`, which the board relays. */
export function noteOwnLink(window: Window & typeof globalThis, u: URL): void {
  if (!APP_DOOR.test(u.pathname) || u.searchParams.has(WATCH)) return;
  (window as Marked).cwOwnLink = true;
  window.dispatchEvent?.(new Event(OWN_LINK_EVENT));
}

export const hasOwnLink = (window: Window): boolean => (window as Marked).cwOwnLink === true;
