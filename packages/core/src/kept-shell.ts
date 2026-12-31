/**
 * What the server, the service worker and the page agree on, so a page opened
 * before on a device can start from the HTML kept there.
 *
 * Two kinds of page have HTML that is the same for every reader: a doc's and
 * a board's. The server marks an answer that is one of them with
 * `SHELL_HEADER`. A board's ordinary HTML names the board, so the copy to keep
 * is a second rendering of it, asked for with `?shell=copy`, that holds
 * `BOARD_ID_SLOT` where the board's id goes and no name at all.
 *
 * The worker answers a page from the kept HTML with `KEPT_PAGE_SCRIPT` put in
 * its head, which asks the server for the same page at once. The page then
 * does what that answer says (`workspaces-app/src/kept-shell.ts`).
 */

export type ShellKind = 'doc' | 'board';

/** On an HTML answer that holds nothing about its reader: which kind it is. */
export const SHELL_HEADER = 'x-cw-shell';

/** `?shell=copy` on a board's address asks for the copy to keep. */
export const SHELL_COPY_PARAM = 'shell';
export const SHELL_COPY_VALUE = 'copy';

/** Where a kept board page has its board's id. */
export const BOARD_ID_SLOT = '__cw_board__';

/** The cache of kept pages, and its key for each kind. */
export const SHELL_CACHE = 'cw-shell-v2';
export const SHELL_KEYS: Readonly<Record<ShellKind, string>> = {
  doc: '/__cw/doc-shell',
  board: '/__cw/board-shell',
};
/** Kept beside them by a page that must load from the server next: the worker
 *  takes it away and lets that one load through. */
export const ASK_SERVER_KEY = '/__cw/ask-server';

/** The cache of `/app/` files. */
export const ASSET_CACHE = 'cw-assets-v1';

/** The tabs are `BOARD_PAGE_TABS` in the server's `workspace-path.ts`; its
 *  `kept-shell.test.ts` holds the two together. The id goes into a script, so
 *  only an id with nothing to escape is taken. */
const BOARD_PAGE = /^\/workspaces\/([A-Za-z0-9_-]+)(?:\/(?:home|tasks|activity|library))?$/;
const DOC_PAGE = /^\/workspaces\/[^/]+\/docs\/[^/]+\/?$/;

export type KeptPageAddress = { kind: 'doc' } | { kind: 'board'; boardId: string };

/** The kind of page at this address, or null for one that is never kept: any
 *  other page, a page's JSON, or the phone preview around a page. */
export function keptPageAt(url: URL): KeptPageAddress | null {
  const q = url.searchParams;
  if (q.has('mobile') || q.has('format') || q.has(SHELL_COPY_PARAM)) return null;
  if (DOC_PAGE.test(url.pathname)) return { kind: 'doc' };
  const boardId = BOARD_PAGE.exec(url.pathname)?.[1];
  return boardId ? { kind: 'board', boardId } : null;
}

/** The `/app/` files a page's HTML names: what it loads, and what the build
 *  says it needs later (`cw-keep` links, the doc page's editor). */
export function appFilesIn(html: string): string[] {
  return [...html.matchAll(/(?:src|href)="(\/app\/[^"?#]+)"/g)].map((m) => m[1] as string);
}

/** The page's own bundle, the last script its HTML names. Its name moves with
 *  every build of the client, so it says which build a page is. */
export function entryIn(html: string): string | null {
  const scripts = [...html.matchAll(/<script\b[^>]*\ssrc="(\/app\/[^"?#]+)"/g)];
  return scripts.at(-1)?.[1] ?? null;
}

/** Whether `res` is the HTML of this kind of page and nothing else. */
export function isShellAnswer(res: Response, kind: ShellKind): boolean {
  return res.status === 200 && res.type === 'basic' && res.headers.get(SHELL_HEADER) === kind;
}

/** What `KEPT_PAGE_SCRIPT` leaves for the page's bundle, on `window`. */
export interface KeptPageStart {
  /** The server's answer for this address, or null when it could not be asked. */
  answer: Promise<Response | null>;
  /** The reader has tapped, typed, or scrolled since the page began. */
  touched: boolean;
}
export const KEPT_PAGE_GLOBAL = '__cwKept';

/**
 * Asks the server for the page it stands on, and watches for the reader's
 * hands from the first moment. `redirect: manual` shows a sign-in redirect as
 * what it is instead of following it to another site.
 */
export function keptPageScript(kind: ShellKind): string {
  const query =
    kind === 'board' ? JSON.stringify(`?${SHELL_COPY_PARAM}=${SHELL_COPY_VALUE}`) : 'l.search';
  return (
    `<script>(function(w,l){var k=w.${KEPT_PAGE_GLOBAL}={touched:false};` +
    '["pointerdown","touchstart","wheel","keydown","input"].forEach(function(t){' +
    'w.addEventListener(t,function(){k.touched=true},{capture:true,passive:true})});' +
    `k.answer=fetch(l.pathname+${query},{redirect:"manual",cache:"no-store",` +
    'headers:{accept:"text/html"}}).catch(function(){return null})' +
    '})(window,location)</script>'
  );
}
