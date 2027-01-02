import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { docPageType } from '../src/doc/doc-load-report.ts';
import {
  type NavigationTimingLike,
  PAGE_LOAD_DEADLINE_MS,
  createHiddenClock,
  loadReportUrl,
  navigationSplit,
  startPageLoadReport,
} from '../src/page-load-report.ts';

/**
 * Every page's load report: one per load, sent at the content or at the
 * deadline without it, to the page's board or — for Home and the review
 * page — to the route for pages on no board.
 */
type Call = { url: string; body: Record<string, unknown> };
let calls: Call[];

beforeEach(() => {
  vi.useFakeTimers();
  calls = [];
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)) });
    return Promise.resolve(new Response('{}'));
  });
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(0), 16));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('where a report goes', () => {
  it('to its board, or to the route for pages on no board', () => {
    expect(loadReportUrl('w 1')).toBe('/workspaces/w%201/load-reports');
    expect(loadReportUrl(null)).toBe('/api/load-reports');
  });
});

describe('one report per page load', () => {
  it('names the page and its content time, once, however often content is shown', () => {
    const r = startPageLoadReport({ page: 'review', workspaceId: null });
    r.contentShown();
    r.contentShown();
    vi.advanceTimersByTime(PAGE_LOAD_DEADLINE_MS + 1);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('/api/load-reports');
    expect(calls[0]?.body.page).toBe('review');
    expect(typeof calls[0]?.body.msToContent).toBe('number');
    expect(typeof calls[0]?.body.msToBoot).toBe('number');
  });

  it('reports at the deadline with the content absent, rather than nothing', () => {
    startPageLoadReport({ page: 'doc', workspaceId: 'w-1' });
    vi.advanceTimersByTime(PAGE_LOAD_DEADLINE_MS - 1);
    expect(calls).toHaveLength(0);
    vi.advanceTimersByTime(2);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('/workspaces/w-1/load-reports');
    expect('msToContent' in (calls[0]?.body ?? {})).toBe(false);
  });

  it('carries the page type it was renamed to', () => {
    const r = startPageLoadReport({ page: 'doc', workspaceId: 'w-1' });
    r.setPage('diff');
    r.contentShown();
    vi.advanceTimersByTime(20);
    expect(calls[0]?.body.page).toBe('diff');
  });
});

describe('content that came in the page’s own HTML', () => {
  /** What the browser recorded of this page's load. */
  const browserSaw = (firstPaint: number | null, responseEnd: number) => {
    vi.spyOn(performance, 'now').mockReturnValue(4800);
    vi.spyOn(performance, 'getEntriesByName').mockImplementation((name) =>
      name === 'first-contentful-paint' && firstPaint !== null
        ? [{ startTime: firstPaint } as PerformanceEntry]
        : [],
    );
    vi.spyOn(performance, 'getEntriesByType').mockImplementation((type) =>
      type === 'navigation'
        ? [{ type: 'navigate', responseStart: 600, responseEnd } as PerformanceNavigationTiming]
        : [],
    );
  };
  const report = () => {
    startPageLoadReport({ page: 'home', workspaceId: null }).contentInHtml();
    vi.advanceTimersByTime(20);
    return calls[0]?.body;
  };
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('is timed at the first paint, not when this script ran', () => {
    browserSaw(710.4, 686);
    expect(report()).toMatchObject({ msToBoot: 4800, msToContent: 710 });
  });

  it('is timed at the end of the HTML when a paint came before the rest of it', () => {
    browserSaw(620, 2960);
    expect(report()).toMatchObject({ msToContent: 2960 });
  });

  it('is timed now where the browser kept no first paint', () => {
    browserSaw(null, 686);
    expect(report()).toMatchObject({ msToContent: 4800 });
  });
});

describe('which page a document is', () => {
  it('a diff member is a diff, a set member a folder, the rest a doc', () => {
    expect(docPageType({ docType: 'diff', workspaceId: 'rev-1' })).toBe('diff');
    expect(docPageType({ docType: 'code', workspaceId: 'tree-1' })).toBe('folder');
    expect(docPageType({ docType: 'markdown', workspaceId: 'tree-1' })).toBe('folder');
    expect(docPageType({ docType: 'markdown', workspaceId: '' })).toBe('doc');
  });
});

/**
 * A hidden tab paints no frame and `performance.now()` keeps counting, so a
 * page hidden between its script and its next frame used to report the whole
 * time it sat in the background as its load. These cases drive the page's
 * visibility and a frame queue that, like a browser's, does not run while
 * the page is hidden.
 */
describe('time the page spent hidden', () => {
  let clock: number;
  let state: DocumentVisibilityState;
  let frames: FrameRequestCallback[];
  const setVisibility = (next: DocumentVisibilityState) => {
    state = next;
    document.dispatchEvent(new Event('visibilitychange'));
    if (next === 'visible') for (const cb of frames.splice(0)) cb(clock);
  };

  beforeEach(() => {
    clock = 100;
    state = 'visible';
    frames = [];
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => state);
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      frames.push(cb);
      if (state === 'visible') for (const f of frames.splice(0)) f(clock);
      return 1;
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('a tab backgrounded before its first frame is marked, with the hidden ms', () => {
    const hidden = createHiddenClock(document, () => clock);
    // contentShown runs while visible, but the page is hidden before the
    // frame it waits for: the browser defers the frame until it is shown.
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      frames.push(cb);
      return 1;
    });
    const r = startPageLoadReport({ page: 'home', workspaceId: null, hidden });
    r.contentShown();
    setVisibility('hidden');
    clock += 19_000;
    setVisibility('visible');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body.msToContent).toBe(19_100);
    expect(calls[0]?.body.hidden).toBe(true);
    expect(calls[0]?.body.hiddenMs).toBe(19_000);
  });

  it('a page still hidden when its script runs is marked', () => {
    state = 'hidden';
    const hidden = createHiddenClock(document, () => clock);
    const r = startPageLoadReport({ page: 'review', workspaceId: null, hidden });
    clock += 5_000;
    setVisibility('visible');
    r.contentShown();
    expect(calls[0]?.body.hidden).toBe(true);
    expect(calls[0]?.body.hiddenMs).toBe(5_000);
  });

  it('a page that was never hidden carries no hidden fields', () => {
    const hidden = createHiddenClock(document, () => clock);
    const r = startPageLoadReport({ page: 'home', workspaceId: null, hidden });
    clock += 40;
    r.contentShown();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body.msToContent).toBe(140);
    expect('hidden' in (calls[0]?.body ?? {})).toBe(false);
    expect('hiddenMs' in (calls[0]?.body ?? {})).toBe(false);
  });

  it('a deadline report from a page hidden the whole time is marked', () => {
    const hidden = createHiddenClock(document, () => clock);
    startPageLoadReport({ page: 'doc', workspaceId: 'w-1', hidden });
    setVisibility('hidden');
    clock += PAGE_LOAD_DEADLINE_MS;
    vi.advanceTimersByTime(PAGE_LOAD_DEADLINE_MS + 1);
    expect(calls[0]?.body.hidden).toBe(true);
    expect(calls[0]?.body.hiddenMs).toBe(PAGE_LOAD_DEADLINE_MS);
    expect('msToContent' in (calls[0]?.body ?? {})).toBe(false);
  });
});

/**
 * Where the time before the first byte went. A navigation over a fresh
 * connection times DNS, TCP and TLS; one over a reused connection opened
 * nothing, and the browser reports those stamps equal (or 0) — which must
 * read as "not measured", never as an instant connection.
 */
describe('the navigation split', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  const fresh: NavigationTimingLike = {
    domainLookupStart: 10.2,
    domainLookupEnd: 22.4,
    connectStart: 22.4,
    connectEnd: 162.9,
    secureConnectionStart: 67.6,
    requestStart: 163.1,
    responseStart: 3_423.6,
    nextHopProtocol: 'h2',
    serverTiming: [
      { name: 'cfEdge', duration: 30 },
      { name: 'shell', duration: 4.4 },
    ],
  };

  it('a fresh connection names each phase, the request wait and the shell time', () => {
    expect(navigationSplit(fresh)).toEqual({
      connReused: false,
      msDns: 12,
      msConnect: 141,
      msTls: 95,
      msToRequestStart: 163,
      msRequestWait: 3_261,
      msServerShell: 4,
      nextHopProtocol: 'h2',
    });
  });

  it('a reused connection reports null for DNS, connect and TLS, not 0', () => {
    // What a browser gives for a kept-alive connection: every connection
    // stamp equal to fetchStart.
    const reused = {
      ...fresh,
      domainLookupStart: 5,
      domainLookupEnd: 5,
      connectStart: 5,
      connectEnd: 5,
      secureConnectionStart: 5,
    };
    const split = navigationSplit(reused);
    expect(split.connReused).toBe(true);
    expect(split.msDns).toBeNull();
    expect(split.msConnect).toBeNull();
    expect(split.msTls).toBeNull();
    // The request half is still measured.
    expect(split.msRequestWait).toBe(3_261);
  });

  it('a browser that withholds the connection stamps knows nothing about reuse', () => {
    const zeroed = {
      ...fresh,
      domainLookupStart: 0,
      domainLookupEnd: 0,
      connectStart: 0,
      connectEnd: 0,
      secureConnectionStart: 0,
    };
    expect(navigationSplit(zeroed)).toMatchObject({
      connReused: null,
      msDns: null,
      msConnect: null,
      msTls: null,
    });
  });

  it('a navigation the service worker answered says so, and claims no connection', () => {
    // The worker answers doc pages itself; the browser then sets every
    // connection stamp to fetchStart, which must not read as a reused one.
    const viaWorker = {
      ...fresh,
      workerStart: 3,
      domainLookupStart: 6,
      domainLookupEnd: 6,
      connectStart: 6,
      connectEnd: 6,
      secureConnectionStart: 6,
    };
    expect(navigationSplit(viaWorker)).toMatchObject({
      viaServiceWorker: true,
      connReused: null,
      msDns: null,
      msConnect: null,
      msTls: null,
      msRequestWait: 3_261,
    });
    expect('viaServiceWorker' in navigationSplit(fresh)).toBe(false);
  });

  it('an Early Hints response cannot shorten the request wait', () => {
    const hinted = { ...fresh, responseStart: 200.1, finalResponseHeadersStart: 3_423.6 };
    expect(navigationSplit(hinted).msRequestWait).toBe(3_261);
  });

  it('plain http has no TLS; a response with no shell metric has no shell time', () => {
    const split = navigationSplit({
      ...fresh,
      secureConnectionStart: 0,
      nextHopProtocol: '',
      serverTiming: [],
    });
    expect(split.msTls).toBeNull();
    expect(split.msConnect).toBe(141);
    expect(split.msServerShell).toBeNull();
    expect('nextHopProtocol' in split).toBe(false);
  });

  it('rides along on the report itself', () => {
    vi.spyOn(performance, 'getEntriesByType').mockImplementation((type: string) =>
      type === 'navigation'
        ? ([{ ...fresh, responseEnd: 3_440, type: 'navigate' }] as unknown as PerformanceEntryList)
        : [],
    );
    const r = startPageLoadReport({ page: 'board', workspaceId: 'w-1' });
    r.contentShown();
    vi.advanceTimersByTime(20);
    expect(calls[0]?.body).toMatchObject({
      msToResponseStart: 3_424,
      msRequestWait: 3_261,
      msServerShell: 4,
      connReused: false,
    });
    expect(calls[0]?.body).not.toHaveProperty('keptShell');
  });

  it('says when the page started from the copy on the device', () => {
    vi.stubGlobal('__cwKept', { answer: Promise.resolve(null), touched: false });
    vi.spyOn(performance, 'getEntriesByType').mockImplementation((type: string) =>
      type === 'navigation'
        ? ([{ ...fresh, responseEnd: 3_440, type: 'navigate' }] as unknown as PerformanceEntryList)
        : [],
    );
    startPageLoadReport({ page: 'doc', workspaceId: 'w-1' }).contentShown();
    vi.advanceTimersByTime(20);
    vi.unstubAllGlobals();
    expect(calls[0]?.body).toMatchObject({ keptShell: true });
  });
});
