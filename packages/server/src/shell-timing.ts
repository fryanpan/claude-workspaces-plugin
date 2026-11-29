/**
 * How long this server took to answer an HTML page, told to the page itself.
 *
 * Two slow loads spent 3.2-3.5s before the first byte while the page's own
 * work was normal, and the load report could not say whether that time was
 * the path (DNS, TCP, TLS, the Cloudflare tunnel) or this server building the
 * shell. The browser exposes a response's `Server-Timing` metrics on the
 * navigation entry (`serverTiming`), so the server names its own share and
 * the page's load report carries it (`msServerShell`, `page-load-report.ts`).
 * Request wait minus shell time is everything between the browser and the
 * handler.
 *
 * What `dur` covers: from the front door (`createHonoApp`'s handler) taking
 * the request to the response leaving it, compression included. Time the
 * request spent queued before the handler ran — an event loop busy with
 * something else — is NOT in it, so a blocked main thread reads as path time.
 *
 * Only HTML responses carry it: those are the navigations a load report reads
 * it from, and a JSON or asset response gains nothing by it.
 */

/** The metric's name. The app reads the same word (`SHELL_TIMING_METRIC`). */
export const SHELL_TIMING_METRIC = 'shell';

/**
 * `response` with a `Server-Timing: shell;dur=<ms>` metric appended when it is
 * HTML; any other response unchanged. Appended, never set, so a proxied app's
 * own metrics survive. A response whose headers are immutable (one returned
 * by `fetch`) is rebuilt around the same body rather than left unmarked.
 */
export function withShellTiming(response: Response, elapsedMs: number): Response {
  const type = response.headers.get('content-type') ?? '';
  if (!type.toLowerCase().startsWith('text/html')) return response;
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return response;
  const metric = `${SHELL_TIMING_METRIC};dur=${elapsedMs.toFixed(1)}`;
  try {
    response.headers.append('server-timing', metric);
    return response;
  } catch {
    const headers = new Headers(response.headers);
    headers.append('server-timing', metric);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}
