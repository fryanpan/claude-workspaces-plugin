/**
 * Whether the service worker holds everything a doc page needs to reload with
 * no network: the page's shell, and every script and stylesheet it loaded.
 *
 * A driver waits for this before it cuts the network. The worker keeps the
 * files one at a time and the shell last (`keepPage`, sw-offline.ts). Waiting
 * for the app bundle alone let a slow runner cut in between, and the reload
 * then had no page to show: "never happened: the doc", seven times in CI
 * on one day.
 */
import type { Cdp } from '../../../scripts/headless-chrome.ts';
import { ASSET_CACHE, SHELL_CACHE, SHELL_KEY } from '../src/sw-offline.ts';

/** What the worker has yet to keep of the page `cdp` shows, by path. */
export async function notKeptYet(cdp: Cdp): Promise<string[]> {
  return (await cdp.evaluate(`(async () => {
    const shell = await (await caches.open(${JSON.stringify(SHELL_CACHE)}))
      .match(${JSON.stringify(SHELL_KEY)});
    const assets = await caches.open(${JSON.stringify(ASSET_CACHE)});
    const loaded = new Set(performance.getEntriesByType('resource')
      .map((e) => new URL(e.name))
      .filter((u) => u.origin === location.origin && /^\\/app\\/.*\\.(?:js|css)$/.test(u.pathname))
      .map((u) => u.href));
    const missing = shell ? [] : ['the shell'];
    for (const href of loaded) {
      if (!(await assets.match(href, { ignoreVary: true }))) missing.push(new URL(href).pathname);
    }
    return missing;
  })()`)) as string[];
}

/** True once nothing is missing, for a driver's poll; null until then. */
export const keptForOffline = async (cdp: Cdp): Promise<true | null> =>
  (await notKeptYet(cdp)).length === 0 ? true : null;
