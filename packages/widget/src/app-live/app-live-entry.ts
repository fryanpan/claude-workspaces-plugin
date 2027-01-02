/**
 * The entry of `/widget/app-live.js`, which the server writes last into an
 * attached app's page (`packages/server/src/app-page-live/page-stream.ts`).
 * Its own file, so the widget every embed loads carries none of it.
 */
import { startAppLive } from './app-live.ts';

const { watch, seen } = (document.currentScript as HTMLScriptElement | null)?.dataset ?? {};
if (watch && seen && window.parent !== window) startAppLive(window, { watch, seen });
