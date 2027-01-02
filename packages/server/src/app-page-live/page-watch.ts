/**
 * An open page of an attached app hears its file change.
 *
 * The dev server behind an app may say nothing when a file changes (Python's
 * `http.server` does not), and only this server can reach it cheaply. So for
 * exactly as long as a reader holds a page's stream (`page-stream.ts`), the
 * page is read over loopback and the version it is on is sent to the stream
 * as `app.page`. A reader's page compares that with the version it was served
 * and reloads itself (`packages/widget/src/app-live/`).
 *
 * The bounds:
 *
 *   - One loop per page however many readers hold it, and the next check is
 *     set only when the last has ended, so checks cannot pile up. A slow app
 *     is asked less often: the wait is at least four times the last check.
 *   - At most `PAGES_MAX` pages in all and `PAGES_PER_APP_MAX` of one app. A
 *     page past them is not watched. Somebody from outside the board can hold
 *     `PAGES_PER_VISITOR_MAX` of an app's, so that they cannot hold them all.
 *   - The time and the bytes of each request are `app-file.ts`'s.
 *   - A failing app is asked every five seconds at most, and no notice comes
 *     of it.
 *
 * Besides the page, the scripts and stylesheets its own tags name under the
 * app's prefix are followed, up to `PAGE_FILES_MAX`. A reader was not told
 * which version of each it got, so the first frame carries the first reading
 * of each, before it is believed, and the page takes those as its own.
 *
 * What was learned about a page is kept while its stream is closed for a
 * moment, because a reload closes and opens it, and the version is sent to a
 * new reader only after a check made since.
 */
import { createHash } from 'node:crypto';
import { type AppFetch, AppFile } from './app-file.ts';
import { PAGE_FILES_MAX, pageFiles } from './page-stamp.ts';

/** The frame's event name. Streams carry it to pages only, never to an agent. */
export const APP_PAGE_EVENT = 'app.page';

export const PAGES_MAX = 48;
export const PAGES_PER_APP_MAX = 12;
/** Of one app, by one share or member: a page's query is part of its address,
 *  so one reader can name as many pages as they like. */
export const PAGES_PER_VISITOR_MAX = 6;
const SLOWEST_MS = 5000;
/** Failed readings after which a file that never answered is left out. */
const MISSING_AFTER = 3;

export interface AppPageFrame {
  event: typeof APP_PAGE_EVENT;
  /** The page's version, absent while none is known or it never settles. */
  stamp?: string;
  /** The newest reading of each script and stylesheet, believed or not, which
   *  a page that has just opened takes as what it got. */
  now: Record<string, string>;
  /** The version of each that is believed in. */
  files: Record<string, string>;
}

export interface WatchedPage {
  channel: string;
  docId: string;
  /** The share or membership the reader came in by, or null for the board's own. */
  visitor: string | null;
  /** The page's address on the dev server. */
  target: URL;
  headers: Record<string, string>;
  /** A script's or stylesheet's address on the dev server, or null when the
   *  tag names something outside the app. */
  resolve: (href: string) => URL | null;
}

export interface PageWatchDeps {
  fetch: AppFetch;
  send: (channel: string, frame: AppPageFrame) => void;
  /** The wait between two checks, and how long a first version must hold. */
  tickMs: number;
  holdMs: number;
  now?: () => number;
  /** Resolves after `ms`, or at once when `signal` aborts. */
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export interface PageWatches {
  /** Make room for a page whose stream is about to open; false when full. */
  open(page: WatchedPage): boolean;
  /** How many readers now hold a channel. */
  sync(channel: string, readers: number): void;
  /** Pages being checked now. */
  active(): number;
  dispose(): void;
}

interface Entry {
  page: WatchedPage;
  html: AppFile;
  files: Map<string, AppFile>;
  readers: number;
  running: AbortController | null;
  /** What the readers were last told, or null before a check since opening. */
  told: string | null;
  /** A reader joined since the last check began. */
  joined: boolean;
}

const waitFor = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    (timer as { unref?: () => void }).unref?.();
    signal.addEventListener('abort', done);
  });

/** A file's name to a page: nothing of the dev server's address. */
const nameOf = (url: string): string => createHash('sha1').update(url).digest('hex').slice(0, 12);

/** What the page and its files are on, as far as it is known. */
function frameOf(e: Entry): AppPageFrame {
  const now: Record<string, string> = {};
  const files: Record<string, string> = {};
  for (const [url, { stamp, misses }] of e.files) {
    if (stamp.restless) continue;
    const name = nameOf(url);
    if (stamp.last !== null) now[name] = stamp.last;
    if (stamp.settled) files[name] = stamp.value as string;
    // Not there: one that turns up later is a change.
    else if (stamp.last === null && misses >= MISSING_AFTER) files[name] = '';
  }
  return {
    event: APP_PAGE_EVENT,
    ...(e.html.stamp.settled && e.html.stamp.value ? { stamp: e.html.stamp.value } : {}),
    now,
    files,
  };
}

export function createPageWatches(deps: PageWatchDeps): PageWatches {
  const now = deps.now ?? (() => Date.now());
  const wait = deps.wait ?? waitFor;
  const entries = new Map<string, Entry>();

  /** The page's own files, keeping what is known of the ones it still names. */
  const follow = (e: Entry, html: string): void => {
    const next = new Map<string, AppFile>();
    for (const href of pageFiles(html)) {
      if (next.size >= PAGE_FILES_MAX) break;
      const url = e.page.resolve(href);
      if (!url || next.has(url.href)) continue;
      next.set(url.href, e.files.get(url.href) ?? new AppFile(url, false, deps.holdMs));
    }
    e.files = next;
  };

  /** One check of the page and its files. False when the page did not answer. */
  const check = async (e: Entry, signal: AbortSignal): Promise<boolean> => {
    const w = { fetch: deps.fetch, now, signal, headers: e.page.headers };
    const text = await e.html.read(w);
    if (text === false) return false;
    if (text !== null) follow(e, text);
    for (const f of e.files.values()) {
      if (signal.aborted) return false;
      if (!f.stamp.restless) await f.read(w);
    }
    return !signal.aborted;
  };

  const tell = (e: Entry, again: boolean): void => {
    const frame = frameOf(e);
    if (frame.stamp === undefined && Object.keys(frame.now).length === 0) return;
    const said = JSON.stringify([frame.stamp, Object.keys(frame.now), frame.files]);
    if (said === e.told && !again) return;
    e.told = said;
    deps.send(e.page.channel, frame);
  };

  const run = async (e: Entry, signal: AbortSignal): Promise<void> => {
    let failed = 0;
    while (!signal.aborted) {
      const from = now();
      const joined = e.joined;
      e.joined = false;
      const ok = await check(e, signal);
      if (signal.aborted) return;
      failed = ok ? 0 : failed + 1;
      if (ok) tell(e, joined);
      else if (joined) e.joined = true;
      // A page that never reads the same twice has no version to send.
      if (e.html.stamp.restless) return;
      const slow = Math.max(deps.tickMs * 2 ** Math.min(failed, 8), (now() - from) * 4);
      await wait(Math.max(deps.tickMs, Math.min(slow, SLOWEST_MS)), signal);
    }
  };

  const stop = (e: Entry): void => {
    e.running?.abort();
    e.running = null;
    e.told = null;
    e.joined = false;
    // Judged again for the next reader, who may come after it was mended.
    if (e.html.stamp.restless) entries.delete(e.page.channel);
  };

  const openPages = (which: (p: WatchedPage) => boolean = () => true): number => {
    let n = 0;
    for (const e of entries.values()) if (e.running && which(e.page)) n += 1;
    return n;
  };
  const full = ({ docId, visitor }: WatchedPage): boolean =>
    openPages() >= PAGES_MAX ||
    openPages((p) => p.docId === docId) >= PAGES_PER_APP_MAX ||
    (visitor !== null &&
      openPages((p) => p.docId === docId && p.visitor === visitor) >= PAGES_PER_VISITOR_MAX);

  return {
    open(page) {
      const held = entries.get(page.channel);
      if (held?.running) return true;
      if (full(page)) return false;
      if (held) {
        held.page = page;
        return true;
      }
      if (entries.size >= PAGES_MAX) {
        for (const [channel, e] of entries) {
          if (e.running) continue;
          entries.delete(channel);
          break;
        }
      }
      entries.set(page.channel, {
        page,
        html: new AppFile(page.target, true, deps.holdMs),
        files: new Map(),
        readers: 0,
        running: null,
        told: null,
        joined: false,
      });
      return true;
    },
    sync(channel, readers) {
      const e = entries.get(channel);
      if (!e) return;
      const joined = readers > e.readers;
      e.readers = readers;
      if (readers === 0) {
        stop(e);
      } else if (!e.running) {
        const ctl = new AbortController();
        e.running = ctl;
        void run(e, ctl.signal);
      } else if (joined) {
        // Told by the next check, not from the last one: this reader may have
        // been served a version saved since.
        e.joined = true;
      }
    },
    active: () => openPages(),
    dispose() {
      for (const e of [...entries.values()]) stop(e);
      entries.clear();
    },
  };
}
