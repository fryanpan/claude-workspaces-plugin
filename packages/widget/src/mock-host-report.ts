import { tapBefore } from '@claude-workspaces/core/mock-tap';
import { UNPROVEN, WORD_MS } from './mock-frame-address.ts';

/** How long the frame may take to load before the report says it never did:
 *  the app's `PAGE_LOAD_DEADLINE_MS`, so "never arrived" means the same. */
const LOAD_DEADLINE_MS = 15_000;

/**
 * The mock page's load report: one per page load. The shape is the app's
 * (`page-load-report.ts` in workspaces-app), written out here because this
 * bundle cannot import the app; the server judges it like every other page's
 * (`slow-load-alarm.ts`).
 *
 * `msToContent` is when the reader can read the mock and comment on it. For
 * most mocks that is when the whole page is parsed. For one whose pictures
 * are sent last (`server/src/mockup-pictures.ts`) it is earlier: the markup is
 * in, the comment controls are up, and every inline picture on the first
 * screen is back in its place, and the page has been painted since. A mock
 * that draws later still, from an answer or a long timer, is not waited for,
 * as it never was. It is NOT when the whole mock is in: that is
 * `msToFrameParsed`, and is what `msToContent` meant for every mock before
 * January 2027, so compare an older report's content with that.
 *
 * The frame tells of both: the live script of a mock with late pictures says
 * `usable` (`mockup-live.ts`), and the bridge, the frame's first script, says `frame-ready` at the
 * document's DOMContentLoaded (`mock-bridge.ts`). Neither waits for the
 * mock's own images from other servers, fonts, map tiles and async scripts,
 * which come from servers we do not run. The frame's `load` does, and is sent
 * as `msToFrameLoad`: measured on staging, a mock whose two images took 3s
 * from another server loaded at 3,051ms and was parsed at 52ms.
 * `msToFrameStart` is when the bridge first ran: the frame's HTML had begun
 * to arrive. `msToWidgetStart` and `msToWidgetEnd` are either side of the
 * comment widget's script (the server writes the two words around it,
 * `mockup-frame-scripts.ts`), so the time from the frame's start splits:
 * between those two is our widget.
 *
 * Every stamp is this page's clock read when the word arrives; the frame
 * sends no numbers. That clock may start late. In Safari a page with an
 * opener policy of its own, which this one has when its frame is on the
 * frame hostname, starts its clock only after its own HTML has arrived: 350
 * ms after the tap on a link with a 150 ms round trip, where the same page
 * without the policy starts at 8 ms. `msBeforeClock` is that hidden time,
 * from the tap the linking page noted (`core/mock-tap.ts`), and is left out
 * when there was no such tap. It is added to none of the others.
 *
 * A frame that says neither word is stamped at its `load`.
 */
export function reportMockLoad(
  frame: HTMLIFrameElement | null,
  workspaceId: string,
  post: (path: string, init: RequestInit) => Promise<Response>,
  listen: (fn: (ev: MessageEvent) => void) => void = () => {},
  now: () => number = () => performance.now(),
  beforeClock: () => number | null = () => tapBefore(window),
): void {
  if (!frame || !workspaceId) return;
  const msToBoot = Math.round(now());
  const msBeforeClock = beforeClock();
  let frameStart: number | null = null;
  let widgetStart: number | null = null;
  let widgetEnd: number | null = null;
  let usable: number | null = null;
  let ready: number | null = null;
  let loaded: number | null = null;
  let sent = false;
  const send = (): void => {
    if (sent) return;
    sent = true;
    clearTimeout(deadline);
    const content = ready === null ? (usable ?? loaded) : Math.min(usable ?? ready, ready);
    post(`/workspaces/${encodeURIComponent(workspaceId)}/load-reports`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({
        page: 'mock',
        msToBoot,
        ...(msBeforeClock === null ? {} : { msBeforeClock }),
        ...(content === null ? {} : { msToContent: content }),
        ...(frameStart === null ? {} : { msToFrameStart: frameStart }),
        ...(widgetStart === null ? {} : { msToWidgetStart: widgetStart }),
        ...(widgetEnd === null ? {} : { msToWidgetEnd: widgetEnd }),
        ...(ready === null ? {} : { msToFrameParsed: ready }),
        ...(loaded === null ? {} : { msToFrameLoad: loaded }),
      }),
    }).catch(() => {});
  };
  const deadline = setTimeout(send, LOAD_DEADLINE_MS);
  listen((ev) => {
    if (sent || ev.source !== frame.contentWindow) return;
    const cw = (ev.data as { cw?: unknown } | null)?.cw;
    if (cw === 'frame-start' && frameStart === null) frameStart = Math.round(now());
    if (cw === 'widget-start' && widgetStart === null) widgetStart = Math.round(now());
    if (cw === 'widget-end' && widgetEnd === null) widgetEnd = Math.round(now());
    if (cw === 'usable' && usable === null) usable = Math.round(now());
    if (cw === 'frame-ready' && ready === null) ready = Math.round(now());
    if (ready !== null && loaded !== null) send();
  });
  frame.addEventListener('load', () => {
    const at = Math.round(now());
    // Perhaps the refusal of a frame that will be asked for again with its
    // ticket, and perhaps a good one whose first word is on its way.
    if (frame.dataset[UNPROVEN] !== undefined) {
      setTimeout(() => frameStart !== null && arrived(at), WORD_MS);
      return;
    }
    arrived(at);
  });
  const arrived = (at: number): void => {
    loaded ??= at;
    // The frame's last word comes from its own process and its load does not,
    // so the load can arrive first: in Chrome it did for every large mock.
    if (ready !== null) send();
    else setTimeout(send, WORD_MS);
  };
}
