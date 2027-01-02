/**
 * An attached app's page, kept on the version its dev server has now.
 *
 * The server watches the page's file while this page holds a stream open to
 * it (`packages/server/src/app-page-live/`) and says which version it is on.
 * When that is not the one this reader has, the frame reloads.
 *
 * A reload and not the swap a mock gets (`mockup-live.ts`): an app's page is
 * scripts loaded by address and modules, and a browser runs a module once per
 * document, so a swapped body would be new markup under the old program. A
 * reload takes what the page's script held in memory. The address, the scroll
 * and the comment panel are carried over (`kept-place.ts`), and a reader in
 * the middle of something is asked first (`reader-busy.ts`).
 *
 * The stream is closed while the tab is hidden, so an unwatched page costs
 * the dev server nothing, and the version is heard again on return.
 */
import { hideChanged, showChanged } from './changed-line.ts';
import { type Kept, leave, panelNow, putBack, takeKept, watchScroll } from './kept-place.ts';
import { OWN_LINK_EVENT, hasOwnLink } from './own-link.ts';
import { RELOADS_MAX, pageVersion, readFrame, recent } from './page-version.ts';
import { watchReader } from './reader-busy.ts';

const PAGE_EVENT = 'app.page';
/** A page still here this long after it was told to go is staying. */
const STAYED_MS = 5000;

/** This frame's address, with the flag that makes it the frame's. A page that
 *  rewrote its own query may have dropped the flag, and without it the board
 *  answers the page that holds the frame. */
function frameAddress(location: Location): { at: string; changed: boolean } {
  const has = new URLSearchParams(location.search).get('cw-frame') === '1';
  const search = has ? location.search : `${location.search || '?'}&cw-frame=1`.replace('?&', '?');
  return { at: location.pathname + search, changed: !has };
}

export interface LiveConfig {
  /** The stream's address. */
  watch: string;
  /** The version the server served. */
  seen: string;
}

/** `go` leaves for the new version; a test passes its own. */
export function startAppLive(
  window: Window & typeof globalThis,
  cfg: LiveConfig,
  go: (address: string | null) => void = (address) =>
    address === null ? window.location.reload() : window.location.replace(address),
): void {
  const { document, location } = window;
  const kept = takeKept(window, frameAddress(location).at);
  const busy = watchReader(window);
  const scrolls = watchScroll(window);
  const version = pageVersion(cfg.seen, kept?.told);
  const reloads = kept?.reloads ?? [];
  let stream: EventSource | null = null;
  let newest: string | undefined = kept?.told;
  /** Reloading, or left to the page's own connection for good. */
  let done = false;
  /** The reader kept the page when it asked about leaving: offer, don't go. */
  let stayed = false;
  let staying = 0;
  if (kept) putBack(window, kept);

  const close = (): void => {
    // The page holding this frame keeps a relayed stream open until told.
    stream?.close();
    stream = null;
  };
  const reload = (): void => {
    if (done) return;
    done = true;
    const { at, changed } = frameAddress(location);
    const panel = panelNow(document);
    const next: Kept = {
      at,
      reloads: [...recent(reloads, Date.now()), Date.now()],
      scrolls: scrolls(),
      ...(newest === undefined ? {} : { told: newest }),
      ...(panel ? { panel } : {}),
    };
    close();
    leave(window, next);
    go(changed ? at + location.hash : null);
    staying = window.setTimeout(() => {
      done = false;
      stayed = true;
      window.name = '';
      showChanged(document, reload);
      open();
    }, STAYED_MS);
  };
  const hear = (ev: Event): void => {
    const frame = readFrame((ev as MessageEvent).data);
    if (!frame || done) return;
    newest = frame.stamp ?? newest;
    if (!version.changed(frame)) {
      // A frame that cannot name the page's version does not say it is back.
      if (frame.stamp !== undefined) hideChanged(document);
    } else if (recent(reloads, Date.now()).length < RELOADS_MAX && !stayed && !busy()) reload();
    else showChanged(document, reload);
  };
  const open = (): void => {
    if (stream || done || document.hidden || hasOwnLink(window)) return;
    stream = new window.EventSource(cfg.watch);
    stream.addEventListener(PAGE_EVENT, hear);
  };

  document.addEventListener('visibilitychange', () => (document.hidden ? close() : open()));
  window.addEventListener('pagehide', () => {
    window.clearTimeout(staying);
    close();
  });
  window.addEventListener('pageshow', open);
  window.addEventListener(OWN_LINK_EVENT, () => {
    done = true;
    close();
    hideChanged(document);
  });
  open();
}
