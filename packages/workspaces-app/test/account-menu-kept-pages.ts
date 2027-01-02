/**
 * Signing out takes away the pages the service worker kept: one person opens
 * a board and a doc until both start from the copies on this device, signs
 * out through the menu, and the next person opens the same two.
 *
 * On a server of its own, by address on this machine. A browser runs a
 * service worker only on https or loopback, and the server gives share
 * visitors none, so the hostnames the rest of the driver uses have no kept
 * pages. People sign in here with the emailed-code session's cookie, which
 * the worker's own requests carry too.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ASSET_CACHE,
  KEPT_PAGE_GLOBAL,
  SHELL_CACHE,
  SHELL_KEYS,
  type ShellKind,
  appFilesIn,
} from '@claude-workspaces/core/kept-shell';
import type { Cdp } from '../../../scripts/headless-chrome.ts';
import { createServer } from '../../server/src/server.ts';
import { signedInPerson } from '../../server/test/signed-in-person.ts';
import { click, openMenu, openUrl, step, until } from './account-menu-kit.ts';
import { type KeptPagesReading, READ_MENU, SIGN_OUT } from './account-menu-probes.ts';

/** The keys in the cache of kept pages, without making the cache. */
const KEPT_KEYS = `(async () => {
  if (!(await caches.has('${SHELL_CACHE}'))) return [];
  const keys = await (await caches.open('${SHELL_CACHE}')).keys();
  return keys.map((r) => new URL(r.url).pathname).sort();
})()`;

/** A kept page's HTML, and the `/app/` files kept beside it. */
const KEPT_COPY = (kind: ShellKind): string => `(async () => {
  const page = await caches.match('${SHELL_KEYS[kind]}', { cacheName: '${SHELL_CACHE}' });
  const files = await (await caches.open('${ASSET_CACHE}')).keys();
  return page ? { html: await page.text(), files: files.map((r) => new URL(r.url).pathname) } : null;
})()`;

/** For the log when a page was never kept: how far the worker got. */
const WORKER = `(async () => {
  const reg = await navigator.serviceWorker?.getRegistration();
  const held = {};
  for (const name of await caches.keys()) held[name] = (await (await caches.open(name)).keys()).length;
  return {
    at: location.pathname, controlled: !!navigator.serviceWorker?.controller, held,
    installing: reg?.installing?.state, waiting: reg?.waiting?.state, active: reg?.active?.state,
  };
})()`;

export async function keptPages(
  tab: Cdp,
  o: { dir: string; appDist: string; widgetDist: string },
): Promise<KeptPagesReading> {
  const dataDir = join(o.dir, 'kept-data');
  const handle = createServer({
    port: 0,
    dataDir,
    markdownAppDistDir: o.appDist,
    widgetDistDir: o.widgetDist,
    requireSignInToWrite: false,
    emailCodeSignIn: true,
  });
  try {
    const base = `http://127.0.0.1:${handle.port}`;
    const ws = handle.tasks.createWorkspace('Harborlight').id;
    const sourceUrl = join(o.dir, 'kept-tides.md');
    writeFileSync(sourceUrl, '# Saltmarsh tide table\n\nHigh at six.\n');
    const made = await fetch(`${base}/workspaces/${ws}/docs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ docId: 'tides', type: 'markdown', sourceUrl }),
    });
    if (!made.ok) throw new Error(`the doc: ${made.status} ${await made.text()}`);
    const { docId } = (await made.json()) as { docId: string };
    const urls: Record<ShellKind, string> = {
      board: `${base}/workspaces/${ws}`,
      doc: `${base}/workspaces/${ws}/docs/${docId}`,
    };
    const signIn = async (name: string) => {
      const email = `${name.toLowerCase()}@harborlight.example`;
      const { cookie = '' } = signedInPerson(handle, dataDir, base, { email, name }).headers;
      const at = cookie.indexOf('=');
      const set = { url: base, name: cookie.slice(0, at), value: cookie.slice(at + 1) };
      await tab.send('Network.setCookie', { ...set, httpOnly: true });
    };
    const keys = () => tab.evaluate(KEPT_KEYS) as Promise<string[]>;
    /** Kept, with every file it names: what the worker needs to answer from it. */
    const keptWhole = (kind: ShellKind) =>
      until(`the ${kind} page to be kept`, async () => {
        const copy = (await tab.evaluate(KEPT_COPY(kind))) as {
          html: string;
          files: string[];
        } | null;
        return copy && appFilesIn(copy.html).every((f) => copy.files.includes(f)) ? true : null;
      });
    /** Open it, and say whether its HTML came from the copy on the device. */
    const startsFromCopy = async (kind: ShellKind) => {
      await openUrl(tab, urls[kind]);
      return (await tab.evaluate(`'${KEPT_PAGE_GLOBAL}' in window`)) as boolean;
    };
    const signedInAs = async () => {
      await openMenu(tab);
      return ((await tab.evaluate(READ_MENU)) as { signedInAs: string }).signedInAs;
    };
    const visit = async () => ({
      board: await startsFromCopy('board'),
      doc: await startsFromCopy('doc'),
    });

    step('Alice’s board and doc are kept by the service worker');
    await tab.send('Network.setExtraHTTPHeaders', { headers: {} });
    // `frameSessions` holds each new target until it is told to run, and a
    // service worker held that way never starts.
    await tab.send('Target.setAutoAttach', {
      autoAttach: false,
      waitForDebuggerOnStart: false,
      flatten: true,
    });
    await signIn('Alice');
    for (const kind of ['board', 'doc'] as const) {
      await openUrl(tab, urls[kind]);
      await keptWhole(kind);
    }
    const first = { fromCopy: await visit(), keys: await keys(), name: await signedInAs() };

    step('Alice signs out; what is kept now');
    await click(tab, `__am.find('${SIGN_OUT}')`, 'the sign-out item');
    await until('the sign-in page', async () =>
      (await tab.evaluate('location.pathname')) === '/signin' ? true : null,
    );
    const keysAfter = await keys();

    step('Bob opens the same two pages');
    await signIn('Bob');
    const next = { fromCopy: await visit(), name: await signedInAs() };
    return { first, keysAfter, next };
  } catch (e) {
    step(`the worker: ${JSON.stringify(await tab.evaluate(WORKER).catch(String))}`);
    throw e;
  } finally {
    await tab.send('Page.navigate', { url: 'about:blank' }).catch(() => {});
    await handle.stop();
  }
}
