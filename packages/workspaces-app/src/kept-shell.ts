/**
 * What a page that started from the HTML kept on this device does with the
 * server's answer.
 *
 * The worker answers a doc or board page from its copy at once
 * (sw-offline.ts), and the script it puts in the page asks the server for the
 * same page beside it. That answer still decides:
 *
 *  - **No answer, or a 5xx.** The page stays, as it did when offline.
 *  - **The same build.** The page stays, and the fresh copy replaces the old.
 *  - **Anything that is not this page**: a sign-in redirect, a 401, 403 or
 *    404, another kind of page. The page loads again from the server, whatever
 *    the reader is doing, and shows what the server says.
 *  - **A newer build.** Its files are fetched and the copy replaced. If the
 *    reader has not touched the page, it loads again at once from that copy.
 *    If they have, or the page has been up for `MOVE_WITHIN_MS`, they get the
 *    "New version available" notice and choose the moment.
 *
 * It cannot go round in circles. A load sent to the server passes the worker
 * by (`ASK_SERVER_KEY`), so what it shows is the server's own answer and it
 * asks nothing further; and a page that has just moved to a new build does
 * not move again inside `MOVE_AGAIN_MS`.
 */
import {
  ASK_SERVER_KEY,
  ASSET_CACHE,
  KEPT_PAGE_GLOBAL,
  type KeptPageStart,
  SHELL_CACHE,
  SHELL_KEYS,
  type ShellKind,
  appFilesIn,
  isShellAnswer,
} from '@claude-workspaces/core/kept-shell';

/** Past this, a page has been read: it no longer moves by itself. */
export const MOVE_WITHIN_MS = 10_000;
/** How soon after moving to a new build a page may move again. Two servers
 *  behind one name, mid-deploy, would otherwise send it back and forth. */
export const MOVE_AGAIN_MS = 60_000;
/** Per kind, because each kind has a copy of its own to move on from. */
const movedAt = (kind: ShellKind): string => `cw.keptPage.movedAt.${kind}`;

const startOf = (win: object): KeptPageStart | null =>
  (win as { [KEPT_PAGE_GLOBAL]?: KeptPageStart })[KEPT_PAGE_GLOBAL] ?? null;

/** Whether this page's HTML came from the copy on the device. */
export function startedFromKeptPage(win: object = globalThis): boolean {
  return startOf(win) !== null;
}

/**
 * Load this page again from the server rather than from the copy. False when
 * the worker could not be told, and the page then must not reload: it would
 * be served the copy, be sent away again, and never stop.
 */
async function askServerNext(caches: CacheStorage): Promise<boolean> {
  try {
    await (await caches.open(SHELL_CACHE)).put(ASK_SERVER_KEY, new Response(''));
    return true;
  } catch {
    // Storage may be full, and a delete still works then.
    return caches.delete(SHELL_CACHE).catch(() => false);
  }
}

/**
 * This page has used up something a reload would not bring back, such as the
 * file an address asked it to open. From here a new build is the reader's to
 * take, as if they had touched the page.
 */
export function holdKeptPage(win: object = globalThis): void {
  const start = startOf(win);
  if (start) start.touched = true;
}

/**
 * A part of the page loaded when it is needed. A kept page is an old build
 * after a deploy, and a part this device never loaded is gone from the server
 * by then: the page loads again from the server, which names parts it has.
 * Only when the server has answered this page and the worker has been told to
 * stand aside. Without both the reload would come back from the copy, miss
 * the same part, and go round.
 */
export async function partOfPage<T>(
  part: Promise<T>,
  env: Pick<KeptPageEnv, 'win' | 'caches' | 'reload'> = {
    win: globalThis,
    caches: globalThis.caches,
    reload: () => window.location.reload(),
  },
): Promise<T> {
  try {
    return await part;
  } catch (err) {
    const res = await startOf(env.win)?.answer.catch(() => null);
    if (res && res.status < 500 && (await askServerNext(env.caches))) env.reload();
    throw err;
  }
}

/** The reader's own Reload: the server's build, not the kept one. */
export async function reloadFromServer(
  reload: () => void = () => window.location.reload(),
  caches: CacheStorage | undefined = globalThis.caches,
): Promise<void> {
  if (caches) await askServerNext(caches);
  reload();
}

export interface KeptPageEnv {
  win: object;
  kind: ShellKind;
  /** The bundle this page runs, as its HTML names it. */
  entry: string | null;
  caches: CacheStorage;
  /** This tab's storage, for when it last moved. */
  tab: Pick<Storage, 'getItem' | 'setItem'>;
  /** Ms since this page's navigation began. */
  age: () => number;
  /** The time of day, in ms. */
  now: () => number;
  reload: () => void;
  /** Tell the reader there is a new build. */
  onNewer: () => void;
}

/** Where a page ended up: `leaving` means a load is already under way. */
export type KeptPageOutcome = 'not-kept' | 'stays' | 'leaving' | 'newer';

/** Do what the server's answer says. Never rejects. */
export async function followServer(o: KeptPageEnv): Promise<KeptPageOutcome> {
  const start = startOf(o.win);
  if (!start) return 'not-kept';
  const res = await start.answer.catch(() => null);
  if (!res || res.status >= 500) return 'stays';
  if (!isShellAnswer(res, o.kind)) {
    // Another page here for good, not a refusal: without this every open of
    // this kind of page would start from the copy and be sent away.
    if (res.status === 200) await dropKept(o);
    if (!(await askServerNext(o.caches))) return 'stays';
    o.reload();
    return 'leaving';
  }
  const kept = await keepAnswer(res, o);
  if (kept === 'same' || kept === 'unread') return 'stays';
  if (kept === 'whole' && !start.touched && mayMove(o)) {
    o.reload();
    return 'leaving';
  }
  o.onNewer();
  return 'newer';
}

async function dropKept(o: KeptPageEnv): Promise<void> {
  try {
    await (await o.caches.open(SHELL_CACHE)).delete(SHELL_KEYS[o.kind]);
  } catch {}
}

/**
 * Replace the copy with the server's page, once every file it names is here.
 * `partial` leaves the old copy, which still runs whole.
 */
async function keepAnswer(
  res: Response,
  o: KeptPageEnv,
): Promise<'same' | 'whole' | 'partial' | 'unread'> {
  let html: string;
  try {
    html = await res.clone().text();
  } catch {
    return 'unread';
  }
  const files = appFilesIn(html);
  const same = o.entry !== null && files.includes(o.entry);
  try {
    const assets = await o.caches.open(ASSET_CACHE);
    const missing: string[] = [];
    for (const f of files) if (!(await assets.match(f, { ignoreVary: true }))) missing.push(f);
    if (missing.length > 0) await assets.addAll(missing);
    await (await o.caches.open(SHELL_CACHE)).put(SHELL_KEYS[o.kind], res);
    return same ? 'same' : 'whole';
  } catch {
    return same ? 'same' : 'partial';
  }
}

/** Whether the page may move by itself now, noting that it does. */
function mayMove(o: KeptPageEnv): boolean {
  if (o.age() > MOVE_WITHIN_MS) return false;
  try {
    if (o.now() - Number(o.tab.getItem(movedAt(o.kind)) ?? 0) < MOVE_AGAIN_MS) return false;
    o.tab.setItem(movedAt(o.kind), String(o.now()));
    return true;
  } catch {
    return false;
  }
}

let outcome: Promise<KeptPageOutcome> = Promise.resolve('not-kept');

/** `followServer` with the real browser, once per page. */
export function followKeptPage(kind: ShellKind, onNewer: () => void): void {
  if (!startedFromKeptPage(window)) return;
  const scripts = document.querySelectorAll('script[type="module"][src^="/app/"]');
  outcome = followServer({
    win: window,
    kind,
    entry: scripts[scripts.length - 1]?.getAttribute('src') ?? null,
    caches: window.caches,
    tab: window.sessionStorage,
    age: () => performance.now(),
    now: () => Date.now(),
    reload: () => window.location.reload(),
    onNewer,
  }).catch(() => 'stays');
}

/**
 * Whether this page is about to load again by itself. Waits for the server's
 * answer, but only as long as the page could still move on it, so the
 * new-version notice is not shown on a page that is already going.
 */
export function keptPageLeaving(): Promise<boolean> {
  const late = new Promise<boolean>((resolve) =>
    setTimeout(() => resolve(false), Math.max(0, MOVE_WITHIN_MS - performance.now())),
  );
  return Promise.race([outcome.then((o) => o === 'leaving'), late]);
}
