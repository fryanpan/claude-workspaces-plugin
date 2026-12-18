/**
 * Whether the service worker holds what a doc page needs to reload with no
 * network: the app bundle, and the page's shell.
 *
 * A driver waits for both before it cuts the network. The worker keeps the
 * files the page named one at a time and the shell after the last of them
 * (`keepPage`, sw-offline.ts). Waiting for the app bundle alone let a slow
 * runner cut in between, and the reload then had no page to show: "never
 * happened: the doc", seven times in CI on one day.
 */
import type { Cdp } from '../../../scripts/headless-chrome.ts';
import { ASSET_CACHE, SHELL_CACHE, SHELL_KEY } from '../src/sw-offline.ts';

/** True once both are kept, for a driver's poll; null until then. */
export const keptForOffline = async (cdp: Cdp): Promise<true | null> =>
  (await cdp.evaluate(`(async () => {
    const shell = await (await caches.open(${JSON.stringify(SHELL_CACHE)}))
      .match(${JSON.stringify(SHELL_KEY)});
    const assets = await (await caches.open(${JSON.stringify(ASSET_CACHE)})).keys();
    return !!shell && assets.some((r) => /\\/app\\/app-[0-9a-f]+\\.js$/.test(r.url));
  })()`)) === true
    ? true
    : null;
