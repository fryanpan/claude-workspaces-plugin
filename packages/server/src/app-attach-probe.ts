/**
 * The first look at a dev server as it is attached: whether anything answers,
 * and its first page's HTML for the link check (`routes/apps.ts`).
 */
import { isHtmlResponse } from './app-proxy.ts';
import { loopbackFetch } from './outbound-fetch.ts';

/** How long an attach waits to learn whether the dev server answers. */
const PROBE_MS = 1500;

/** The app's origin was checked as loopback when it was attached. */
const attachedAppFetch = loopbackFetch('attached-app');

/** The most of the root page the link check reads. */
const PROBE_HTML_MAX = 2 * 1024 * 1024;

/** Does anything answer at the app's root, and what HTML is its page?
 *  `root` is the origin and the path the app's first page is asked at.
 *  Informational: a server not started yet is an ordinary state to attach
 *  in. `html` is null for anything but a 2xx HTML answer. */
export async function probeApp(root: string): Promise<{ reachable: boolean; html: string | null }> {
  let r: Response;
  try {
    r = await attachedAppFetch(root, {
      redirect: 'manual',
      signal: AbortSignal.timeout(PROBE_MS),
    });
  } catch {
    return { reachable: false, html: null };
  }
  const length = Number(r.headers.get('content-length') ?? 0);
  if (!r.ok || !isHtmlResponse(r.headers) || length > PROBE_HTML_MAX) {
    await r.body?.cancel();
    return { reachable: true, html: null };
  }
  try {
    const html = await r.text();
    return { reachable: true, html: html.length > PROBE_HTML_MAX ? null : html };
  } catch {
    return { reachable: true, html: null };
  }
}
