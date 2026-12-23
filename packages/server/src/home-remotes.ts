/**
 * Bryan's Home on the Mac, across servers: the pull that brings each project
 * server's review items here.
 *
 * **Pull, not push.** The Mac calls out to every other server; no server
 * ever calls the Mac. Each request goes to `/workspaces/<board>/home-feed`,
 * at that server's own project address when `addresses` names one and at the
 * one address otherwise, so the board router Worker sends it to the server
 * that holds that board, and Access admits it on the service token this file
 * sends for that server (one token per server, never shared).
 *
 * **One audience per project.** Once a project has its own Access
 * application, its server admits only that application's stamp, so the feed
 * must be asked for at the project's own address: there Access stamps the
 * service token with the project's audience. Asked at the one address, the
 * stamp would carry the one address's audience, which the project's server
 * refuses, and the Worker redirects it anyway (`ONE_ADDRESS_ORIGIN`).
 *
 * **One table.** Which server holds which board is the Worker's own
 * `BOARD_ORIGINS`, read with the Worker's own parser (`parseBoardOrigins`).
 * Every board listed under another origin is pulled; the Mac's own origin
 * (`self`) is skipped, since its boards are already on Home.
 *
 * **Live.** For each remote board the Mac holds one event stream open
 * (`…/home-feed/events:stream`). Its frames carry no content: each one makes
 * the Mac re-read that board's feed, and a feed that changed tells open Home
 * pages to redraw (`onChange`, which the server wires to `landing.changed`).
 * The stream is read again from scratch whenever it reopens, so nothing
 * missed while it was down stays missed. A stream that drops is reopened
 * with a doubling wait, 1s to 30s.
 *
 * **Recovering without news.** Two faults leave a stream looking open while
 * Home shows old rows, and neither waits for the board to change. A feed read
 * that fails while the stream stays open is tried again on the same doubling
 * wait until one succeeds. And a stream that sends nothing for three
 * keepalives is closed and reopened: the other machine may have restarted
 * without its close ever arriving here.
 *
 * **Without Access.** A server running `CW_SIGNIN=better-auth` has no Access
 * application in front of it, so a service token proves nothing there. A
 * board named in `boardTokens` is pulled with that board's own agent token
 * instead (`Authorization: Bearer at2…`), renewed before it runs out and
 * kept in the data directory (`home-remote-tokens.ts`).
 *
 * **Answering.** The owner's answer to a remote item goes out through
 * `answer`, signed with that server's own key (`home-remote-answers.ts`).
 *
 * Everything a remote answers goes through `readHomeFeed` before it is kept.
 */
import { tracked } from './held-sizes.ts';
import {
  type HomeFeedEscalation,
  type HomeFeedLead,
  type HomeFeedRow,
  MAX_FEED_BYTES,
  readHomeFeed,
} from './home-feed.ts';
import {
  type RemoteAnswer,
  type RemoteAnswerResult,
  createRemoteAnswers,
  loadAnswerKeys,
} from './home-remote-answers.ts';
import { createHomeRemoteTokens } from './home-remote-tokens.ts';
import type { HomeRemotesConfig } from './home-remotes-config.ts';
import { configuredHostFetch } from './outbound-fetch.ts';
import { SSE_KEEPALIVE_MS } from './sse.ts';

export {
  type HomeRemotesConfig,
  type ServiceToken,
  homeRemotesFromEnv,
  parseHomeRemotesConfig,
} from './home-remotes-config.ts';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** One remote board, as Home draws it. */
export interface RemoteBoardView {
  boardId: string;
  boardName: string;
  rows: HomeFeedRow[];
  /** Rows refused whole on the last read. */
  dropped: number;
  /** Links removed from kept rows on the last read. */
  linksRefused: number;
  /** null before the first read finishes; false when the last read failed,
   *  in which case `rows` are the last ones read. */
  reached: boolean | null;
  /** The board's stall escalation as its server last reported it: present
   *  while nobody is on the board there (`remote-escalations.ts`). */
  escalation?: HomeFeedEscalation;
  /** The board's lead as its server last reported it (`lead-status.ts`). */
  lead?: HomeFeedLead;
  /** When something last happened on the board, epoch ms. Absent before the
   *  first read, and from a server too old to send it. */
  lastActivity?: number;
  /** The origin its rows' links open on: the board's project address when
   *  the config's `addresses` names one. Absent, a link stays a path on
   *  this server. Taken from the config only, never from the feed. */
  linkBase?: string;
}

/** The most bytes of stream held while waiting for a frame to end. */
const MAX_FRAME_BYTES = 64_000;
const FEED_TIMEOUT_MS = 10_000;
/** How long a stream may send nothing before it is taken for dead. The other
 *  end writes a keepalive every `SSE_KEEPALIVE_MS`. */
export const SILENT_STREAM_MS = 3 * SSE_KEEPALIVE_MS;

/** A failure this file names itself, so its words are safe to log. */
class FeedError extends Error {}

/** What went wrong, in words that can hold no address, header or token: our
 *  own reason, or the error's code or class name. */
function failureKind(err: unknown): string {
  if (err instanceof FeedError) return err.message;
  const { code, name } = (err ?? {}) as { code?: unknown; name?: unknown };
  const kind = [code, name].find((v) => typeof v === 'string' && /^\w{1,64}$/.test(v));
  return typeof kind === 'string' ? kind : 'error';
}

/** Run `fn` after `ms`; the returned function cancels it. */
export type Schedule = (fn: () => void, ms: number) => () => void;

const onTimer: Schedule = (fn, ms) => {
  const t = setTimeout(fn, ms);
  return () => clearTimeout(t);
};

export interface HomeRemotes {
  /** Open every stream. Called once the server is bound. */
  start(): void;
  /** Every remote board, in table order. */
  boards(): RemoteBoardView[];
  /** Tell a remote board's server that Team Lead here holds the dead
   *  stretch that began at `deadSince`; true when it took the word. */
  acknowledge(boardId: string, deadSince: number): Promise<boolean>;
  /** Whether Home holds a key to answer this board's server with. */
  canAnswer(boardId: string): boolean;
  /** An answer to this item may have landed and the feed has not been read
   *  since. */
  unconfirmed(key: string): boolean;
  /** Send the owner's answer. The caller has proved the owner and that the
   *  item is in `boards()`. */
  answer(boardId: string, answer: RemoteAnswer): Promise<RemoteAnswerResult>;
  dispose(): void;
}

/** Origin hostname → the boards it holds: where that remote's links may point. */
function boardsByOrigin(table: Map<string, string>): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const [board, origin] of table) {
    const set = out.get(origin) ?? new Set<string>();
    set.add(board);
    out.set(origin, set);
  }
  return out;
}

export function createHomeRemotes(opts: {
  config: HomeRemotesConfig;
  fetch?: FetchLike;
  /** A remote board's view changed: tell open Home pages. */
  onChange: () => void;
  retryMs?: number;
  maxRetryMs?: number;
  /** Every wait this file makes, for a test that steps time itself. */
  schedule?: Schedule;
  /** Where renewed board tokens are kept (`home-remote-tokens.ts`). */
  stateFile?: string;
  now?: () => number;
}): HomeRemotes {
  const { config, onChange } = opts;
  const fetchFn: FetchLike =
    opts.fetch ?? configuredHostFetch([config.address, ...config.addresses.values()]);
  const retryMs = opts.retryMs ?? 1000;
  const maxRetryMs = opts.maxRetryMs ?? 30_000;
  const held = boardsByOrigin(config.table);
  const views = tracked('home-remotes.views', new Map<string, RemoteBoardView>());
  for (const [boardId, origin] of config.table) {
    if (origin === config.self) continue;
    if (!config.tokens.has(origin) && !config.boardTokens.has(boardId)) continue;
    const own = config.addresses.get(origin);
    views.set(boardId, {
      boardId,
      boardName: boardId,
      rows: [],
      dropped: 0,
      linksRefused: 0,
      reached: null,
      ...(own ? { linkBase: own } : {}),
    });
  }
  const controllers = tracked('home-remotes.controllers', new Set<AbortController>());
  const pending = tracked('home-remotes.pending', new Set<() => void>());
  let disposed = false;
  const schedule = opts.schedule ?? onTimer;
  const later: Schedule = (fn, ms) => {
    const stop = schedule(() => {
      pending.delete(cancel);
      fn();
    }, ms);
    const cancel = (): void => {
      pending.delete(cancel);
      stop();
    };
    pending.add(cancel);
    return cancel;
  };

  const boardTokens = createHomeRemoteTokens({
    tokens: config.boardTokens,
    ...(opts.stateFile ? { stateFile: opts.stateFile } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  });
  const baseFor = (boardId: string): string =>
    config.addresses.get(config.table.get(boardId) ?? '') ?? config.address;
  const accessHeaders = (boardId: string): Record<string, string> => {
    const token = config.tokens.get(config.table.get(boardId) ?? '');
    return token
      ? { 'cf-access-client-id': token.clientId, 'cf-access-client-secret': token.clientSecret }
      : {};
  };
  const renew = async (boardId: string, token: string): Promise<string | null> => {
    const res = await fetchFn(`${baseFor(boardId)}/api/board-tokens/refresh`, {
      method: 'POST',
      headers: { ...accessHeaders(boardId), authorization: `Bearer ${token}` },
      redirect: 'manual',
      signal: AbortSignal.timeout(FEED_TIMEOUT_MS),
    });
    if (res.status !== 200) return null;
    const body = (await res.json()) as { token?: unknown };
    return typeof body.token === 'string' ? body.token : null;
  };
  const headersFor = async (boardId: string, accept: string): Promise<Record<string, string>> => {
    const bearer = await boardTokens.fresh(boardId, renew);
    return {
      accept,
      ...accessHeaders(boardId),
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    };
  };
  const feedUrl = (boardId: string, tail = ''): string =>
    `${baseFor(boardId)}/workspaces/${encodeURIComponent(boardId)}/home-feed${tail}`;

  const keep = (boardId: string, next: RemoteBoardView): void => {
    const was = views.get(boardId);
    views.set(boardId, next);
    if (JSON.stringify(was) !== JSON.stringify(next)) onChange();
  };

  const answerKeys = loadAnswerKeys(config.answerKeys);
  const answers = createRemoteAnswers({
    keyFor: (boardId) => answerKeys.get(config.table.get(boardId) ?? ''),
    originFor: baseFor,
    post: async (boardId, body, signal) =>
      fetchFn(feedUrl(boardId, '/answer'), {
        method: 'POST',
        headers: {
          ...(await headersFor(boardId, 'application/json')),
          'content-type': 'application/json',
        },
        body,
        redirect: 'manual',
        signal,
      }),
    remove: (boardId, key) => {
      const view = views.get(boardId);
      if (view) keep(boardId, { ...view, rows: view.rows.filter((r) => r.key !== key) });
    },
    refresh: (boardId) => {
      if (!disposed) void refresh(boardId);
    },
    onChange,
    ...(opts.now ? { now: opts.now } : {}),
  });

  /** One read. True when the board answered with a feed. */
  const readFeed = async (boardId: string): Promise<boolean> => {
    const prior = views.get(boardId);
    if (!prior) return false;
    const origin = config.table.get(boardId) ?? '';
    const stillWaiting = answers.reading(boardId);
    try {
      const res = await fetchFn(feedUrl(boardId), {
        headers: await headersFor(boardId, 'application/json'),
        redirect: 'manual',
        signal: AbortSignal.timeout(FEED_TIMEOUT_MS),
      });
      if (res.status !== 200) throw new FeedError(`status ${res.status}`);
      if (Number(res.headers.get('content-length') ?? 0) > MAX_FEED_BYTES)
        throw new FeedError('answer too large');
      const body = await res.text();
      if (body.length > MAX_FEED_BYTES) throw new FeedError('answer too large');
      const feed = readHomeFeed(JSON.parse(body), boardId, held.get(origin) ?? new Set());
      if (!feed) throw new FeedError('not a feed');
      if (feed.dropped > 0 || feed.linksRefused > 0) {
        console.error(
          `[home-remotes] ${boardId}: ${feed.dropped} row(s) refused, ${feed.linksRefused} link(s) removed`,
        );
      }
      const { linkBase } = prior;
      if (prior.reached === false) console.error(`[home-remotes] ${boardId}: reached again.`);
      const rows = stillWaiting(feed.rows);
      keep(boardId, { boardId, ...feed, rows, reached: true, ...(linkBase ? { linkBase } : {}) });
      return true;
    } catch (err) {
      if (disposed) return false;
      if (prior.reached !== false) {
        console.error(`[home-remotes] ${boardId}: not reached (${failureKind(err)}); retrying.`);
      }
      // The view as it is now: an answer may have removed a row meanwhile.
      keep(boardId, { ...(views.get(boardId) ?? prior), reached: false });
      return false;
    }
  };

  // One read at a time per board; a frame during a read asks for one more.
  const reading = tracked('home-remotes.reading', new Map<string, Promise<void>>());
  const again = tracked('home-remotes.again', new Set<string>());
  // A read that failed while its board's stream is open has nothing else to
  // repeat it, so it repeats itself. With no stream, `follow` reads each try.
  const streaming = tracked('home-remotes.streaming', new Set<string>());
  const retries = tracked(
    'home-remotes.retries',
    new Map<string, { delay: number; cancel: () => void }>(),
  );
  const clearRetry = (boardId: string): void => {
    retries.get(boardId)?.cancel();
    retries.delete(boardId);
  };
  const retryRead = (boardId: string): void => {
    const last = retries.get(boardId);
    last?.cancel();
    const delay = last ? Math.min(last.delay * 2, maxRetryMs) : retryMs;
    retries.set(boardId, { delay, cancel: later(() => void refresh(boardId), delay) });
  };
  const refresh = (boardId: string): Promise<void> => {
    const inflight = reading.get(boardId);
    if (inflight) {
      again.add(boardId);
      return inflight;
    }
    const run = (async () => {
      let read = false;
      do {
        again.delete(boardId);
        read = await readFeed(boardId);
      } while (again.has(boardId) && !disposed);
      reading.delete(boardId);
      if (read || !streaming.has(boardId)) clearRetry(boardId);
      else if (!disposed) retryRead(boardId);
    })();
    reading.set(boardId, run);
    return run;
  };

  const readFrames = async (
    body: ReadableStream<Uint8Array>,
    boardId: string,
    signal: AbortSignal,
    heard: () => void,
  ): Promise<void> => {
    const reader = body.getReader();
    // A remote that ignores the abort still lets go of this reader.
    signal.addEventListener('abort', () => void reader.cancel().catch(() => {}), { once: true });
    const decoder = new TextDecoder();
    let buf = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      heard();
      buf += decoder.decode(value, { stream: true });
      let sep = buf.indexOf('\n\n');
      while (sep >= 0) {
        if (/^event: landing\.changed$/m.test(buf.slice(0, sep))) void refresh(boardId);
        buf = buf.slice(sep + 2);
        sep = buf.indexOf('\n\n');
      }
      if (buf.length > MAX_FRAME_BYTES) throw new Error('frame too long');
    }
  };

  const wait = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      later(resolve, ms);
    });

  const follow = async (boardId: string): Promise<void> => {
    let delay = retryMs;
    while (!disposed) {
      const ctrl = new AbortController();
      controllers.add(ctrl);
      // Armed before the request, so one that is never answered ends too.
      const listen = () => later(() => ctrl.abort(), SILENT_STREAM_MS);
      let silence = listen();
      const heard = (): void => {
        silence();
        silence = listen();
      };
      try {
        const res = await fetchFn(feedUrl(boardId, '/events:stream'), {
          headers: await headersFor(boardId, 'text/event-stream'),
          redirect: 'manual',
          signal: ctrl.signal,
        });
        if (res.status !== 200 || !res.body) throw new FeedError(`status ${res.status}`);
        heard();
        delay = retryMs;
        streaming.add(boardId);
        clearRetry(boardId);
        void refresh(boardId);
        await readFrames(res.body, boardId, ctrl.signal, heard);
        if (ctrl.signal.aborted) throw new FeedError('silent');
      } catch {
        // Unreachable, refused, dropped or silent: read once so Home says so.
        streaming.delete(boardId);
        if (!disposed) await refresh(boardId);
      } finally {
        silence();
        streaming.delete(boardId);
        controllers.delete(ctrl);
      }
      if (disposed) return;
      await wait(delay);
      delay = Math.min(delay * 2, maxRetryMs);
    }
  };

  const acknowledge = async (boardId: string, deadSince: number): Promise<boolean> => {
    if (!views.has(boardId) || disposed) return false;
    try {
      const res = await fetchFn(feedUrl(boardId, '/escalation-ack'), {
        method: 'POST',
        headers: {
          ...(await headersFor(boardId, 'application/json')),
          'content-type': 'application/json',
        },
        body: JSON.stringify({ deadSince }),
        redirect: 'manual',
        signal: AbortSignal.timeout(FEED_TIMEOUT_MS),
      });
      if (res.status !== 200) return false;
      return ((await res.json()) as { held?: unknown }).held === true;
    } catch {
      return false;
    }
  };

  return {
    start() {
      for (const boardId of views.keys()) void follow(boardId);
    },
    boards: () => [...views.values()],
    acknowledge,
    canAnswer: answers.canAnswer,
    unconfirmed: answers.unconfirmed,
    answer: answers.answer,
    dispose() {
      disposed = true;
      for (const c of controllers) c.abort();
      for (const cancel of [...pending]) cancel();
      controllers.clear();
    },
  };
}
