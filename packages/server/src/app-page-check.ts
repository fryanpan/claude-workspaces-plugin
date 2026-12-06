/**
 * Whether an app address an agent points at is a page, or the app server's
 * listing of a folder.
 *
 * A static file server over a site's source folder (Python's `http.server`,
 * `serve`, nginx with autoindex) answers a folder that has no `index.html`
 * with a list of the files in it. An agent that points its followers at such
 * an address (`point_at`, `routes/workspace-point.ts`) takes every person
 * following it off the doc they were reading and onto that list. On
 * 2026-12-05 that list held one row, `page.mdx`, and the owner read it as
 * the doc link opening "a folder listing".
 *
 * So the point is checked first: one request to the app's own server for the
 * address, and a listing is refused with a message the agent can act on.
 * Anything else (a page, an error, a server that does not answer) is not
 * judged here. An app that is down is an ordinary state, and the door says so
 * to whoever arrives.
 */
import { isHtmlResponse, upstreamBase, upstreamUrl } from './app-proxy.ts';

/** How long the check waits on the app's server before letting the point through. */
export const APP_PAGE_CHECK_MS = 1500;

/** Redirects followed on the app's own server, as a folder's missing slash makes. */
const MAX_REDIRECTS = 3;

/** A listing page is small; a page past this size is not read. */
const MAX_HTML = 512 * 1024;

/**
 * The titles the common static servers give a folder listing: Python's
 * http.server, nginx and Apache, and `serve`. Each names the folder's path, so
 * a slash must follow, and a page titled "Index of Recipes" is not one.
 */
const LISTING_TITLE = /<title[^>]*>\s*(?:Directory listing for|Index of|Files within)\s+\//i;

/** Whether `html` is a static server's listing of a folder. */
export function isDirectoryListing(html: string): boolean {
  return LISTING_TITLE.test(html);
}

export interface AppPageCheckDeps {
  /** The app doc's meta, never hydrating it; undefined for a doc not on this board. */
  peekMeta: (
    docId: string,
  ) => { docId?: string; type?: string; sourceUrl?: string; appServesPrefix?: boolean } | undefined;
  /** A loopback fetch, as the app door uses. */
  fetch: (url: URL, init: RequestInit) => Promise<Response>;
  timeoutMs?: number;
}

/**
 * The app server's URL for a board address under `/workspaces/<ws>/apps/`,
 * or null when the address is not an attached app's.
 */
export function appUpstreamFor(
  workspaceId: string,
  address: string,
  deps: Pick<AppPageCheckDeps, 'peekMeta'>,
): URL | null {
  const prefix = `/workspaces/${encodeURIComponent(workspaceId)}/apps/`;
  if (!address.startsWith(prefix)) return null;
  const [rest = '', query] = address.slice(prefix.length).split(/\?(.*)/s);
  const slash = rest.indexOf('/');
  if (slash < 0) return null;
  let docId: string;
  try {
    docId = decodeURIComponent(rest.slice(0, slash));
  } catch {
    return null;
  }
  const meta = deps.peekMeta(docId);
  if (meta?.type !== 'app' || !meta.sourceUrl) return null;
  return upstreamUrl(
    meta.sourceUrl,
    rest.slice(slash + 1),
    query ? `?${query}` : '',
    upstreamBase(meta, workspaceId, meta.docId ?? docId),
  );
}

/** True only when the app's server answers `address` with a folder listing. */
export async function isAppListingAt(
  workspaceId: string,
  address: string,
  deps: AppPageCheckDeps,
): Promise<boolean> {
  let url = appUpstreamFor(workspaceId, address, deps);
  if (!url) return false;
  const origin = url.origin;
  const signal = AbortSignal.timeout(deps.timeoutMs ?? APP_PAGE_CHECK_MS);
  let res: Response | null = null;
  // A folder asked for without its slash is redirected to it, and the door
  // relays that redirect, so the reader lands where the redirect leads. The
  // hops are followed only while they stay on the app's own server.
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    try {
      res = await deps.fetch(url, { redirect: 'manual', signal });
    } catch {
      return false;
    }
    const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
    if (!location) break;
    await res.body?.cancel().catch(() => {});
    let next: URL;
    try {
      next = new URL(location, url);
    } catch {
      return false;
    }
    if (next.origin !== origin || hop === MAX_REDIRECTS) return false;
    url = next;
  }
  if (!res) return false;
  const length = Number(res.headers.get('content-length') ?? 0);
  if (!res.ok || !isHtmlResponse(res.headers) || length > MAX_HTML) {
    await res.body?.cancel().catch(() => {});
    return false;
  }
  try {
    const html = await res.text();
    return html.length <= MAX_HTML && isDirectoryListing(html);
  } catch {
    return false;
  }
}
