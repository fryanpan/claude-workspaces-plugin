/**
 * One load report per page load, from every page: how long the page took to
 * show its main content, and which page it was.
 *
 * The board reported its load from the day "the board is slow on the iPad"
 * stopped being a memory; nothing else did, so a review page that took 5-10s
 * on a phone (19 Oct 2026) raised nothing. Each page now measures the moment
 * its own main content is on screen — the board's task list, Home's workspace
 * list, the review page's first item, a doc's text, a mock's frame, a diff, a
 * folder's file — and the server judges every one against the same two
 * seconds (`server/src/slow-load-alarm.ts`).
 *
 * Both stamps are ms from navigation start (`performance.now()`'s zero), so
 * they compare across pages and across loads. `msToBoot` is when the page's
 * own script started; `msToContent` is the content, and is ABSENT, never zero,
 * when it had not arrived by the deadline — that load is the one most worth
 * recording. A page started from the kept copy that then loads again, for a
 * new build or a refusal (`kept-shell.ts`), is two loads: each reports from
 * its own start, and neither says how long the two took together.
 *
 * Where it posts: a page on a board posts to that board's
 * `/workspaces/<ws>/load-reports`, which a share member of the board may
 * reach; Home and the review page are on no board and post to
 * `/api/load-reports`. The mock's host page reports from the widget bundle,
 * which cannot import this module, with the same shape (`mock-host-report.ts`).
 *
 * Two kinds of number ride along so a slow report names where its time went
 * rather than only how much there was:
 *
 * - **Hidden time.** Both stamps run on `performance.now()`, which keeps
 *   counting while the tab is hidden, and a hidden tab paints no frame. A
 *   Home tab sent to the background between its script and its next frame
 *   reported the whole time it sat there as load time. A report from a page
 *   that was hidden at any point before it was sent carries `hidden: true`
 *   and the hidden ms this page saw (`hiddenMs`), and the server keeps it out
 *   of the budget (`slow-load-alarm.ts`).
 * - **Where the request went.** `msToResponseStart` / `msToResponseEnd` are
 *   the navigation's own timing: everything before `msToResponseStart` is the
 *   network and the server rendering the shell; everything after
 *   `msToResponseEnd` is this page's own work. The time before the response
 *   is split further (`navigationSplit`): connection setup (`msDns`,
 *   `msConnect`, `msTls`), the wait from sending the request to its first
 *   byte (`msRequestWait`), and inside that wait the server's own time on the
 *   shell (`msServerShell`, from its `Server-Timing: shell` header). A
 *   request wait far above the shell time is the path between — the tunnel
 *   and the edge — not the server.
 */
import { startedFromKeptPage } from './kept-shell.ts';
import { asBackgroundWrite } from './signin/write-gate.ts';

export type PageType =
  | 'board'
  | 'home'
  | 'review'
  | 'doc'
  | 'mock'
  | 'diff'
  | 'folder'
  | 'diff-switch';

export interface PageLoadReportInput {
  page: PageType;
  /** The board the page is on, or null for Home and the review page. */
  workspaceId: string | null;
  msToBoot: number;
  /** null when the content never arrived before the deadline. */
  msToContent: number | null;
  /** Page-specific values that ride along, flat. */
  fields?: Record<string, number | string>;
}

/** Where a report goes: its board's route, or the one for pages on no board. */
export function loadReportUrl(workspaceId: string | null): string {
  return workspaceId
    ? `/workspaces/${encodeURIComponent(workspaceId)}/load-reports`
    : '/api/load-reports';
}

/**
 * POST the report.
 *
 * Fire-and-forget by construction: a recorder must never break the page it
 * measures, so the fetch swallows its own failure.
 */
export function postPageLoadReport(
  input: PageLoadReportInput,
  hidden: HiddenClock = pageHiddenClock(),
): void {
  const { page, workspaceId, msToBoot, msToContent, fields } = input;
  const seen = hidden.read();
  // What the network actually moved: "slow because big" and "slow because
  // far" need different fixes, and the report should tell them apart.
  const resources = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
  sendReport(workspaceId, {
    page,
    msToBoot,
    ...(msToContent !== null ? { msToContent } : {}),
    ...fields,
    ...navigationFields(),
    ...(seen.hidden ? { hidden: true, hiddenMs: seen.hiddenMs } : {}),
    resourceCount: resources.length,
    transferBytes: resources.reduce((sum, r) => sum + (r.transferSize || 0), 0),
    decodedBytes: resources.reduce((sum, r) => sum + (r.decodedBodySize || 0), 0),
  });
}

function sendReport(workspaceId: string | null, report: Record<string, unknown>): void {
  // Nobody asked for this POST — it is telemetry about the load that just
  // happened. Marked, so that a signed-out reader gets the standing bar
  // rather than a modal demanding they sign in to do something they never
  // did. Measured on the board: unmarked, it raised the modal within four
  // seconds of opening it.
  asBackgroundWrite(() => {
    void fetch(loadReportUrl(workspaceId), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(report),
    }).catch(() => {});
  });
}

/** How long a page waits for its content before reporting that it never came.
 *  The board's own deadline, so every page's "never arrived" means the same. */
export const PAGE_LOAD_DEADLINE_MS = 15_000;

export interface PageLoadClock {
  /** Name the page once it is known — a doc page learns it is a diff or a
   *  folder only when its meta arrives. */
  setPage(page: PageType): void;
  /** The main content has been put in the DOM. Stamped on the next frame, so
   *  the number is when it was painted rather than when it was written. */
  contentShown(): void;
  /** The main content came in the page's own HTML, so it was on screen before
   *  this script ran. Stamped from the browser's record of its first paint. */
  contentInHtml(): void;
}

/**
 * When the HTML's own content was on screen: the first paint, or the end of
 * the HTML when a paint came before all of it had arrived. Null where the
 * browser kept no first paint, as for a page opened in a hidden tab.
 */
function msToHtmlShown(): number | null {
  const paint = performance.getEntriesByName('first-contentful-paint')[0];
  if (!paint) return null;
  const nav = performance.getEntriesByType('navigation')[0] as
    | PerformanceNavigationTiming
    | undefined;
  return Math.round(Math.max(paint.startTime, nav?.responseEnd ?? 0));
}

/**
 * Start the one report this page load sends: `msToBoot` is now, the content
 * stamp is the first `contentShown()`, and the report goes once — at the
 * content, or at the deadline without it.
 */
export function startPageLoadReport(opts: {
  page: PageType;
  workspaceId: string | null;
  deadlineMs?: number;
  /** Page-specific values, asked for as the report goes. */
  fields?: () => Record<string, number | string>;
  /** The page's hidden clock; tests hand in their own. */
  hidden?: HiddenClock;
}): PageLoadClock {
  const hidden = opts.hidden ?? pageHiddenClock();
  let page = opts.page;
  const msToBoot = Math.round(performance.now());
  let sent = false;
  const send = (msToContent: number | null): void => {
    if (sent) return;
    sent = true;
    clearTimeout(deadline);
    postPageLoadReport(
      {
        page,
        workspaceId: opts.workspaceId,
        msToBoot,
        msToContent,
        ...(opts.fields ? { fields: opts.fields() } : {}),
      },
      hidden,
    );
  };
  const deadline = setTimeout(() => send(null), opts.deadlineMs ?? PAGE_LOAD_DEADLINE_MS);
  const contentShown = (shownAt: () => number | null = () => null): void => {
    if (sent) return;
    const stamp = (): void => send(shownAt() ?? Math.round(performance.now()));
    // A tab opened in the background paints no frame until it is shown, and
    // waiting for one would report the reader's delay as the page's.
    if (document.visibilityState === 'hidden') stamp();
    else requestAnimationFrame(stamp);
  };
  return {
    setPage(next) {
      page = next;
    },
    contentShown: () => contentShown(),
    contentInHtml: () => contentShown(msToHtmlShown),
  };
}

export interface FileSwitchClock {
  /** The new file's surface has mounted. */
  mounted(): void;
  /** The new file is on the page. Stamped on the next frame, like a load. */
  contentShown(): void;
  /** The reader left before it arrived, so nothing is sent. */
  abandon(): void;
}

/**
 * Time one file switch inside an open diff, from the click to the new file on
 * screen.
 *
 * Its stamps run from the click, not from navigation start, so `msToBoot` is
 * zero: the server judges a report only when that stamp is present. The
 * navigation and resource fields stay off it, because they describe the page's
 * own load, long past. Hidden time is what this switch saw, not what the page
 * has seen since it opened.
 */
export function startFileSwitchReport(opts: {
  workspaceId: string;
  deadlineMs?: number;
  hidden?: HiddenClock;
}): FileSwitchClock {
  const hidden = opts.hidden ?? pageHiddenClock();
  const startedAt = performance.now();
  const hiddenBefore = hidden.read().hiddenMs;
  const startedHidden = document.visibilityState === 'hidden';
  const sinceClick = (): number => Math.round(performance.now() - startedAt);
  let msToMount: number | null = null;
  let done = false;
  const send = (msToContent: number | null): void => {
    if (done) return;
    done = true;
    clearTimeout(deadline);
    const hiddenMs = hidden.read().hiddenMs - hiddenBefore;
    sendReport(opts.workspaceId, {
      page: 'diff-switch',
      msToBoot: 0,
      ...(msToContent !== null ? { msToContent } : {}),
      ...(msToMount !== null ? { msToMount } : {}),
      ...(startedHidden || hiddenMs > 0 ? { hidden: true, hiddenMs } : {}),
    });
  };
  const deadline = setTimeout(() => send(null), opts.deadlineMs ?? PAGE_LOAD_DEADLINE_MS);
  return {
    mounted() {
      msToMount ??= sinceClick();
    },
    contentShown() {
      if (done) return;
      if (document.visibilityState === 'hidden') send(sinceClick());
      else requestAnimationFrame(() => send(sinceClick()));
    },
    abandon() {
      done = true;
      clearTimeout(deadline);
    },
  };
}

/** What a page's hidden clock has seen by the moment it is read. */
export interface HiddenReading {
  /** The page was hidden at some point before this read, or when it started. */
  hidden: boolean;
  /** The hidden ms this page observed. A floor: time hidden before the
   *  page's script ran is counted only where the browser records it. */
  hiddenMs: number;
}

export interface HiddenClock {
  read(): HiddenReading;
}

/**
 * Count the time `doc` spends hidden from now on, plus — where the browser
 * keeps `visibility-state` entries (Chromium) — whether it was hidden before
 * this script ran. Safari keeps none, so there a page hidden only before its
 * script ran reads as never hidden; a page still hidden when the script runs
 * is caught by `visibilityState`.
 */
export function createHiddenClock(
  doc: Document = document,
  now: () => number = () => performance.now(),
): HiddenClock {
  let hiddenSince: number | null = doc.visibilityState === 'hidden' ? now() : null;
  let hiddenMs = 0;
  let everHidden = hiddenSince !== null || hiddenBeforeScript();
  doc.addEventListener('visibilitychange', () => {
    if (doc.visibilityState === 'hidden') {
      everHidden = true;
      if (hiddenSince === null) hiddenSince = now();
    } else if (hiddenSince !== null) {
      hiddenMs += now() - hiddenSince;
      hiddenSince = null;
    }
  });
  return {
    read() {
      const open = hiddenSince !== null ? now() - hiddenSince : 0;
      return { hidden: everHidden, hiddenMs: Math.round(hiddenMs + open) };
    },
  };
}

/** A `visibility-state` entry says the page was hidden before now. */
function hiddenBeforeScript(): boolean {
  try {
    return performance.getEntriesByType('visibility-state').some((e) => e.name === 'hidden');
  } catch {
    return false;
  }
}

let shared: HiddenClock | null = null;

/** The page's one hidden clock, started the first time anything asks — the
 *  import of this module by the page's entry, below. */
export function pageHiddenClock(): HiddenClock {
  shared ??= createHiddenClock();
  return shared;
}
if (typeof document !== 'undefined') pageHiddenClock();

/** The navigation's request timing, in the report's units. Empty where the
 *  browser has no navigation entry. */
function navigationFields(): Record<string, number | string | boolean | null> {
  const nav = performance.getEntriesByType('navigation')[0] as
    | PerformanceNavigationTiming
    | undefined;
  if (!nav) return {};
  return {
    msToResponseStart: Math.round(nav.responseStart),
    msToResponseEnd: Math.round(nav.responseEnd),
    navType: nav.type,
    ...(startedFromKeptPage() ? { keptShell: true } : {}),
    ...navigationSplit(nav),
  };
}

/** The parts of a navigation entry `navigationSplit` reads. */
export type NavigationTimingLike = Pick<
  PerformanceNavigationTiming,
  | 'domainLookupStart'
  | 'domainLookupEnd'
  | 'connectStart'
  | 'connectEnd'
  | 'secureConnectionStart'
  | 'requestStart'
  | 'responseStart'
  | 'nextHopProtocol'
> & {
  serverTiming?: readonly Pick<PerformanceServerTiming, 'name' | 'duration'>[];
  /** 0 unless a service worker answered the navigation. */
  workerStart?: number;
  /** Chromium only: the final (non-1xx) response's headers. */
  finalResponseHeadersStart?: number;
};

/** The Server-Timing metric the server names its shell time with
 *  (`server/src/shell-timing.ts`). */
export const SHELL_TIMING_METRIC = 'shell';

/**
 * Where the time before the first byte went, so a slow `msToResponseStart`
 * names its half: setting up the connection, or waiting on the request.
 *
 * Every value is whole ms, or null when there is nothing to measure — never a
 * zero standing in for "unknown":
 *
 * - **A reused connection** (`connReused: true`). The browser opened no
 *   connection for this navigation, so it reports the DNS and connect stamps
 *   equal (`connectStart === connectEnd`). A 0ms connect would read as an
 *   instant one; it is null, because nothing was connected. `msDns`,
 *   `msConnect` and `msTls` are all null then. Timers are coarsened, so a
 *   sub-millisecond connect on loopback can read as reused too.
 * - **Connection stamps withheld** (`connectStart` is 0): nothing is known
 *   about the connection, so `connReused` is null as well as the three spans.
 * - **Answered by the service worker** (`viaServiceWorker: true`, from
 *   `workerStart`). The doc pages' worker answers their navigation itself
 *   (`sw-offline.ts`), and the browser then sets every connection stamp to
 *   `fetchStart` — which would read as a reused connection that never was. So
 *   `connReused` and the three spans are null, and `msRequestWait` covers
 *   whatever the worker did: its own fetch, reading the kept page, or
 *   `SHELL_TIMEOUT_MS` and then the kept page. `keptShell: true` on the report
 *   says the page came from the kept copy; no server built it, so
 *   `msServerShell` is null then.
 * - **No TLS** (`secureConnectionStart` is 0, as on plain http): `msTls` null.
 *
 * `msConnect` includes the TLS handshake, as the browser measures it;
 * `msTls` is that handshake alone. `msRequestWait` ends at the final
 * response's headers where the browser says (`finalResponseHeadersStart`), so
 * a 103 Early Hints from the edge cannot shorten it. `msServerShell` is null
 * when the response carried no `shell` Server-Timing metric (an older server,
 * or a browser that does not expose `serverTiming`).
 */
export function navigationSplit(
  nav: NavigationTimingLike,
): Record<string, number | string | boolean | null> {
  const span = (start: number, end: number): number | null =>
    start > 0 && end > 0 && end >= start ? Math.round(end - start) : null;
  const viaServiceWorker = (nav.workerStart ?? 0) > 0;
  const connReused =
    viaServiceWorker || nav.connectStart <= 0 ? null : !(nav.connectEnd > nav.connectStart);
  const timed = connReused === false;
  const shell = nav.serverTiming?.find((t) => t.name === SHELL_TIMING_METRIC);
  const firstByte =
    (nav.finalResponseHeadersStart ?? 0) > 0
      ? (nav.finalResponseHeadersStart as number)
      : nav.responseStart;
  return {
    connReused,
    ...(viaServiceWorker ? { viaServiceWorker: true } : {}),
    msDns: timed ? span(nav.domainLookupStart, nav.domainLookupEnd) : null,
    msConnect: timed ? span(nav.connectStart, nav.connectEnd) : null,
    msTls:
      timed && nav.secureConnectionStart > 0
        ? span(nav.secureConnectionStart, nav.connectEnd)
        : null,
    msToRequestStart: nav.requestStart > 0 ? Math.round(nav.requestStart) : null,
    msRequestWait: span(nav.requestStart, firstByte),
    msServerShell:
      shell && Number.isFinite(shell.duration) && shell.duration >= 0
        ? Math.round(shell.duration)
        : null,
    ...(nav.nextHopProtocol ? { nextHopProtocol: nav.nextHopProtocol.slice(0, 32) } : {}),
  };
}
