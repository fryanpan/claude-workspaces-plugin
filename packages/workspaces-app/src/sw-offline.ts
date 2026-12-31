/**
 * The service worker's kept half: which requests it answers, and how.
 *
 * Three kinds, none of which hold anything about a reader:
 *
 *  - **The HTML of a doc page and of a board page.** Each kind is one page
 *    for every reader (core's `kept-shell.ts` says how the server marks it),
 *    so one copy of each serves them all. When the copy is here and so is
 *    every file it names, it answers at once, and the script put in it asks
 *    the server for the same page beside it. The page follows that answer
 *    (`kept-shell.ts`): away to a refusal, or on to a new build. Without a
 *    whole copy the network answers, and the copy only when the network does
 *    not: offline, a 5xx, or a link silent for `SHELL_TIMEOUT_MS`.
 *  - **`/app/` files.** A content-hashed name never changes bytes, so it is
 *    answered from the cache when present. Any other `/app/` file goes to the
 *    network and falls back to the cache only when the network fails.
 *
 * What the page shows is not here. A doc's text and a board's tasks are the
 * page's own IndexedDB copies (doc-cache.ts), each scoped to an identity.
 * Nothing else is answered from a cache: no API read, no mock, no Home.
 */
import {
  ASK_SERVER_KEY,
  ASSET_CACHE,
  BOARD_ID_SLOT,
  type KeptPageAddress,
  SHELL_CACHE,
  SHELL_COPY_PARAM,
  SHELL_COPY_VALUE,
  SHELL_KEYS,
  appFilesIn,
  entryIn,
  isShellAnswer,
  keptPageAt,
  keptPageScript,
} from '@claude-workspaces/core/kept-shell';

export { ASSET_CACHE, SHELL_CACHE };
/** Where the doc page's HTML is kept. */
export const SHELL_KEY = SHELL_KEYS.doc;
export const CURRENT_CACHES: readonly string[] = [SHELL_CACHE, ASSET_CACHE];
/** How long a navigation waits on the network before the kept page answers. */
export const SHELL_TIMEOUT_MS = 3000;
/** Past this many kept files, the oldest go. */
export const MAX_ASSETS = 400;

const HASHED = /-[0-9a-z]{8,}\.(?:js|css)$/;

export type OfflineRoute = 'shell' | 'hashed' | 'app' | null;

/** Which way a same-origin GET is answered; null leaves it to the browser. */
export function offlineRoute(url: URL, mode: string, origin: string): OfflineRoute {
  if (url.origin !== origin) return null;
  if (mode === 'navigate') return keptPageAt(url) ? 'shell' : null;
  if (!url.pathname.startsWith('/app/')) return null;
  if (url.pathname === '/app/BUILD_INFO.txt' || url.pathname.endsWith('.map')) return null;
  return HASHED.test(url.pathname) ? 'hashed' : 'app';
}

/**
 * Vary is ignored on a match. The server sends `Vary: Origin` on scripts, and
 * a module script's request carries an `Origin` header that the page's own
 * keep-page fetch does not, so an exact match missed every script a reload
 * asked for. The bytes behind one `/app/` URL do not change with either
 * header: the encoding is undone before the response reaches the cache.
 */
const MATCH: CacheQueryOptions = { ignoreVary: true };

/** A response worth keeping: a whole, same-origin 200. */
function keepable(res: Response): boolean {
  return res.ok && res.status === 200 && res.type === 'basic';
}

export interface OfflineDeps {
  caches: CacheStorage;
  fetch: (req: Request | string) => Promise<Response>;
  /** The worker's `event.waitUntil`, so a cache write outlives the response. */
  waitUntil: (p: Promise<unknown>) => void;
  timeoutMs?: number;
}

async function trim(cache: Cache): Promise<void> {
  const keys = await cache.keys();
  for (const key of keys.slice(0, Math.max(0, keys.length - MAX_ASSETS))) await cache.delete(key);
}

/** The kept HTML, if every file it names is content-addressed and kept too:
 *  then it runs whole, whatever the server serves by now. */
async function wholePage(kept: Response | undefined, caches: CacheStorage): Promise<string | null> {
  if (!kept) return null;
  const html = await kept.clone().text();
  const files = appFilesIn(html);
  if (files.length === 0 || !files.every((f) => HASHED.test(f))) return null;
  const have = new Set(
    (await (await caches.open(ASSET_CACHE)).keys()).map((r) => new URL(r.url).pathname),
  );
  return files.every((f) => have.has(f)) ? html : null;
}

/** Headers that describe the reply the copy came from, not this one. */
const OF_THE_REPLY = ['content-encoding', 'content-length', 'server-timing'];

/** The kept HTML as this address's page, which then asks the server itself. */
function startFrom(html: string, kept: Response, page: KeptPageAddress): Response {
  const headers = new Headers(kept.headers);
  for (const name of OF_THE_REPLY) headers.delete(name);
  const own = page.kind === 'board' ? html.replaceAll(BOARD_ID_SLOT, page.boardId) : html;
  return new Response(own.replace('<head>', `<head>${keptPageScript(page.kind)}`), { headers });
}

export async function answerShell(req: Request, d: OfflineDeps): Promise<Response> {
  const page = keptPageAt(new URL(req.url));
  if (!page) return d.fetch(req);
  const shells = await d.caches.open(SHELL_CACHE);
  const fromServer = await shells.delete(ASK_SERVER_KEY);
  const kept = await shells.match(SHELL_KEYS[page.kind]);
  const whole = fromServer ? null : await wholePage(kept, d.caches);
  if (kept && whole !== null) return startFrom(whole, kept, page);
  const net = d.fetch(req).then(async (res) => {
    // A board's own HTML names it; `keepPage` asks for the copy to keep.
    if (isShellAnswer(res, page.kind) && page.kind === 'doc') {
      await shells.put(SHELL_KEYS.doc, res.clone());
    }
    return res;
  });
  d.waitUntil(net.catch(() => null));
  // A page sent to the server by its last answer waits for as long as the
  // server takes: the kept page would only send it there again.
  const timeout = new Promise<null>((resolve) => {
    if (!fromServer) setTimeout(() => resolve(null), d.timeoutMs ?? SHELL_TIMEOUT_MS);
  });
  const first = await Promise.race([net.catch(() => null), timeout]);
  // A 5xx is the tunnel saying the box is unreachable, which is offline too.
  if (first && first.status < 500) return first;
  if (kept) return startFrom(await kept.clone().text(), kept, page);
  return first ?? net;
}

export async function answerHashed(req: Request, d: OfflineDeps): Promise<Response> {
  const cache = await d.caches.open(ASSET_CACHE);
  const hit = await cache.match(req, MATCH);
  if (hit) return hit;
  const res = await d.fetch(req);
  if (keepable(res)) d.waitUntil(cache.put(req, res.clone()).then(() => trim(cache)));
  return res;
}

export async function answerApp(req: Request, d: OfflineDeps): Promise<Response> {
  const cache = await d.caches.open(ASSET_CACHE);
  try {
    const res = await d.fetch(req);
    if (keepable(res)) d.waitUntil(cache.put(req, res.clone()).then(() => trim(cache)));
    return res;
  } catch (err) {
    const hit = await cache.match(req, MATCH);
    if (hit) return hit;
    throw err;
  }
}

/** What a page posts once it has loaded: the files it fetched before this
 *  worker controlled it, and its own address. */
export interface KeepPageMessage {
  type: 'keep-page';
  shell: string;
  assets: string[];
}

export function isKeepPage(data: unknown): data is KeepPageMessage {
  const m = data as Partial<KeepPageMessage> | null;
  return (
    !!m &&
    m.type === 'keep-page' &&
    typeof m.shell === 'string' &&
    Array.isArray(m.assets) &&
    m.assets.every((a) => typeof a === 'string')
  );
}

/** Keep the `/app/` files among `files` that are not kept already. */
async function keepFiles(files: readonly string[], origin: string, d: OfflineDeps): Promise<void> {
  const assets = await d.caches.open(ASSET_CACHE);
  for (const raw of files) {
    let url: URL;
    try {
      url = new URL(raw, origin);
    } catch {
      continue;
    }
    const route = offlineRoute(url, 'no-cors', origin);
    if (route !== 'hashed' && route !== 'app') continue;
    if (await assets.match(url.href, MATCH)) continue;
    try {
      const res = await d.fetch(url.href);
      if (keepable(res)) await assets.put(url.href, res);
    } catch {}
  }
}

/** Keep what a page loaded before this worker was there to see it. */
export async function keepPage(m: KeepPageMessage, origin: string, d: OfflineDeps): Promise<void> {
  await keepFiles(m.assets.slice(0, 50), origin, d);
  let shell: URL;
  try {
    shell = new URL(m.shell, origin);
  } catch {
    return;
  }
  const page = shell.origin === origin ? keptPageAt(shell) : null;
  if (!page) return;
  const shells = await d.caches.open(SHELL_CACHE);
  const whole = await wholePage(await shells.match(SHELL_KEYS[page.kind]), d.caches);
  // Whole, and the build this page is running: nothing newer to keep.
  const entry = whole === null ? null : entryIn(whole);
  if (entry !== null && m.assets.includes(entry)) return;
  try {
    if (page.kind === 'board') shell.searchParams.set(SHELL_COPY_PARAM, SHELL_COPY_VALUE);
    const res = await d.fetch(shell.href);
    if (!isShellAnswer(res, page.kind)) return;
    await keepFiles(appFilesIn(await res.clone().text()), origin, d);
    await shells.put(SHELL_KEYS[page.kind], res);
  } catch {}
}
