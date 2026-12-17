/**
 * The fixture app both multiplayer drivers attach: a "map" whose view is a
 * zoom level, each viewer's own, and whose layers are shared state. It loads
 * `/widget/app-state.js` and exposes what it holds on `window` for the
 * driver to read.
 *
 * audit: no-text — a fixture page, read by nothing but the browser.
 */

export const APP_HTML: string = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Riverbend map</title>
<script src="/widget/app-state.js"></script>
<style>
 body{margin:0;font:16px/1.5 system-ui,sans-serif}
 header{display:flex;flex-wrap:wrap;gap:8px;padding:8px}
 button{font:inherit;padding:6px 10px}
</style></head><body>
<header>
 <button id="zoom-in">Zoom in</button>
 <button id="zoom-out">Zoom out</button>
 <button id="add-layer">Add Saltmarsh ferries</button>
 <button id="follow">Follow</button>
</header>
<p>Zoom <span id="zoom">1</span>; layers <span id="layers"></span></p>
<script>
 window.__view = { zoom: 1 };
 window.__layers = [];
 const draw = () => {
   document.getElementById('zoom').textContent = String(window.__view.zoom);
   document.getElementById('layers').textContent = window.__layers.join(', ');
 };
 cwApp.connect().then((app) => {
   window.__app = app;
   const take = (s) => { window.__layers = Array.isArray(s.layers) ? s.layers : []; draw(); };
   take(app.state);
   app.on('state', take);
   app.on('show', (view) => {
     window.__view = view;
     app.setView(view);
     draw();
   });
   const move = (by) => {
     window.__view = { zoom: window.__view.zoom + by };
     app.setView(window.__view, { user: true });
     draw();
   };
   document.getElementById('zoom-in').onclick = () => move(1);
   document.getElementById('zoom-out').onclick = () => move(-1);
   document.getElementById('add-layer').onclick = () => app.push('layers', 'saltmarsh-ferries');
   document.getElementById('follow').onclick = () => app.follow(app.people[0]?.key ?? null);
   app.setView(window.__view);
   window.__ready = true;
 });
</script></body></html>`;

/** The frame's zoom, or null before the app loaded. */
export const ZOOM = 'window.__view?.zoom ?? null';
/** The layers the frame drew, or null before it connected. */
export const LAYERS = 'window.__ready ? window.__layers : null';
/** One of the app's buttons. */
export const button = (id: string): string => `document.getElementById(${JSON.stringify(id)})`;
