/**
 * The stream an app's page hears its changes on, and the script that opens it.
 *
 * The stream is at the page's own address with `cw-watch=1` added, so what
 * decides who may read the page decides who may hear of it: the same gate,
 * the same board scope, and the same path check (`upstreamUrl`), which
 * `routes/apps.ts` has run before it calls `answerPageWatch`. The parameter
 * is the board's own and never reaches the dev server (`FRAME_PARAMS`,
 * `mockup-frame.ts`).
 *
 * Readers of the same page share one channel, and so one check loop. The
 * channel names the app, the dev server's address and the language asked for,
 * because a dev server may answer each language differently.
 */
import { createHash } from 'node:crypto';
import { escapeAttr } from '../mockup-frame-scripts.ts';
import { PAGE_WATCH_PARAM, searchWithoutFrameParam } from '../mockup-frame.ts';
import { type SseBus, openSseStream } from '../sse.ts';
import type { PageWatches, WatchedPage } from './page-watch.ts';

const CHANNEL = 'app-page~';

/** Whether a request asks to hear a page change, not for the page. */
export const isPageWatch = (req: Request, url: URL): boolean =>
  req.method === 'GET' && url.searchParams.get(PAGE_WATCH_PARAM) === '1';

/** Wire a page's stream count to its check loop. The bus calls it with every
 *  channel that gained or lost a stream. */
export function syncPageWatch(sse: SseBus, watches: PageWatches, channel: string): void {
  if (channel.startsWith(CHANNEL)) watches.sync(channel, sse.count(channel));
}

export interface PageWatchAsk {
  req: Request;
  docId: string;
  target: URL;
  resolve: WatchedPage['resolve'];
  /** The share and the membership the reader came in by, so that revoking
   *  either ends the stream. */
  shareId: string | null;
  shareMember: string | null;
}

/** The stream, or 204 when no more pages are being watched, which tells an
 *  `EventSource` not to ask again. */
export function answerPageWatch(sse: SseBus, watches: PageWatches, a: PageWatchAsk): Response {
  const headers: Record<string, string> = {
    accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
    'accept-encoding': 'identity',
  };
  for (const name of ['accept-language', 'user-agent']) {
    const v = a.req.headers.get(name);
    if (v) headers[name] = v;
  }
  const key = [a.docId, headers['accept-language'] ?? '', a.target.href].join('\n');
  const channel = `${CHANNEL}${createHash('sha1').update(key).digest('hex')}`;
  const page: WatchedPage = {
    channel,
    docId: a.docId,
    visitor: a.shareMember ?? a.shareId,
    target: a.target,
    headers,
    resolve: a.resolve,
  };
  if (!watches.open(page)) return new Response(null, { status: 204 });
  return openSseStream(
    sse,
    channel,
    a.shareId ?? undefined,
    undefined,
    undefined,
    undefined,
    a.shareMember ?? undefined,
  );
}

/**
 * `html` with the script that follows its changes last. `injectFrameScripts`
 * writes the script's bytes in place of the address.
 */
export function withPageLive(html: string, page: URL, seen: string): string {
  const own = searchWithoutFrameParam(page.search);
  const watch = `${page.pathname}${own}${own ? '&' : '?'}${PAGE_WATCH_PARAM}=1`;
  return `${html}<script src="/widget/app-live.js" data-watch="${escapeAttr(watch)}" data-seen="${escapeAttr(seen)}"></script>`;
}
