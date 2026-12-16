/**
 * `/widget/app-state.js`: the app state client on `window.cwApp`.
 *
 *     <script src="/widget/app-state.js"></script>
 *     const app = await cwApp.connect();
 *     app.on('state', (s) => draw(s));
 *     app.on('show', (view) => map.jumpTo(view));
 *     map.on('moveend', (e) =>
 *       app.setView({ center: map.getCenter(), zoom: map.getZoom() }, { user: !!e.originalEvent }));
 *
 * Inside an app the board serves, the server has written the socket's path
 * and a token into the frame (`server/src/app-state/seed.ts`). A separate
 * bundle, not part of `widget.iife.js`: only an app that shares state loads it.
 */
import type { AppStateSeed } from '@claude-workspaces/core/app-state';
import { type AppState, connectAppState, readAppStateSeed } from './app-state-client.ts';

function connect(opts: { seed?: AppStateSeed } = {}): Promise<AppState> {
  const seed = opts.seed ?? readAppStateSeed(document);
  if (!seed) {
    return Promise.reject(
      new Error('No app state token on this page: it is written into an app the board serves.'),
    );
  }
  return connectAppState(seed, {
    WebSocket: window.WebSocket,
    location: window.location,
    // The host page's origin is the board's; the frame cannot know it from
    // inside an opaque origin, and the messages carry nothing secret.
    post: (msg) => window.parent.postMessage(msg, '*'),
    onHost: (fn) =>
      window.addEventListener('message', (ev) => {
        if (ev.source === window.parent) fn(ev.data);
      }),
  });
}

(window as unknown as { cwApp: { connect: typeof connect } }).cwApp = { connect };
