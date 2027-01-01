/**
 * The mock page's load report stops its content clock when the mock can be
 * read and commented on, which the frame says as `usable`. When the whole
 * document was parsed is beside it as `msToFrameParsed`, and when the mock's
 * own images and scripts from other servers finished as `msToFrameLoad`. The real
 * browser walk, with a slow image on another server, is
 * `mock-load-report-browser.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UNPROVEN } from '../src/mock-frame-address.ts';
import { reportMockLoad } from '../src/mock-host-report.ts';
import { whenParsed } from '../src/mock-host.ts';

type Listener = (ev: MessageEvent) => void;

function rig() {
  let t = 0;
  const frameWindow = {} as Window;
  const loads: Array<() => void> = [];
  const dataset: DOMStringMap = {};
  const frame = {
    contentWindow: frameWindow,
    dataset,
    addEventListener: (type: string, fn: () => void) => {
      if (type === 'load') loads.push(fn);
    },
  } as unknown as HTMLIFrameElement;
  const posted: Array<Record<string, unknown>> = [];
  const post = vi.fn(async (_path: string, init: RequestInit) => {
    posted.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return new Response('{}');
  });
  let heard: Listener = () => {};
  reportMockLoad(
    frame,
    'w-harbor',
    post,
    (fn) => {
      heard = fn;
    },
    () => t,
  );
  const say = (cw: string, source: unknown = frameWindow) =>
    heard({ data: { cw }, source } as unknown as MessageEvent);
  return {
    at: (ms: number) => {
      t = ms;
    },
    say,
    load: () => {
      for (const fn of loads) fn();
    },
    posted,
    post,
    dataset,
  };
}

describe('the mock load report', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('stamps content when the frame is parsed and reports the frame load beside it', () => {
    const r = rig();
    r.at(40);
    r.say('frame-start');
    r.at(52);
    r.say('frame-ready');
    r.at(3051);
    r.load();
    expect(r.post).toHaveBeenCalledTimes(1);
    expect(r.post.mock.calls[0]?.[0]).toBe('/workspaces/w-harbor/load-reports');
    expect(r.posted[0]).toEqual({
      page: 'mock',
      msToBoot: 0,
      msToFrameStart: 40,
      msToContent: 52,
      msToFrameParsed: 52,
      msToFrameLoad: 3051,
    });
  });

  it('stamps content when the frame can be used, and the rest of the page beside it', () => {
    const r = rig();
    r.at(900);
    r.say('usable');
    r.at(2_600);
    r.say('frame-ready');
    r.at(2_700);
    r.load();
    expect(r.posted[0]).toEqual({
      page: 'mock',
      msToBoot: 0,
      msToContent: 900,
      msToFrameParsed: 2_600,
      msToFrameLoad: 2_700,
    });
  });

  it('never calls a page usable later than it was parsed', () => {
    const r = rig();
    r.at(700);
    r.say('frame-ready');
    r.at(740);
    r.say('usable');
    r.load();
    expect(r.posted[0]).toMatchObject({ msToContent: 700, msToFrameParsed: 700 });
  });

  it('stamps either side of our widget, so the rest of the wait is the mock’s', () => {
    const r = rig();
    r.at(40);
    r.say('frame-start');
    r.at(900);
    r.say('widget-start');
    r.at(980);
    r.say('widget-end');
    r.at(1000);
    r.say('frame-ready');
    r.load();
    expect(r.posted[0]).toMatchObject({
      msToFrameStart: 40,
      msToWidgetStart: 900,
      msToWidgetEnd: 980,
      msToContent: 1000,
    });
  });

  it("waits for the frame's word that it was parsed when its load came first", () => {
    const r = rig();
    r.at(900);
    r.say('usable');
    r.at(2_600);
    r.load();
    r.say('frame-ready');
    expect(r.posted[0]).toMatchObject({
      msToContent: 900,
      msToFrameParsed: 2_600,
      msToFrameLoad: 2_600,
    });
  });

  it('falls back to the frame load when no bridge said the frame was ready', () => {
    const r = rig();
    r.at(70);
    r.load();
    vi.runAllTimers();
    expect(r.posted[0]).toEqual({ page: 'mock', msToBoot: 0, msToContent: 70, msToFrameLoad: 70 });
  });

  it('reports the parsed stamp at the deadline when the frame load never comes', () => {
    const r = rig();
    r.at(60);
    r.say('frame-ready');
    vi.advanceTimersByTime(15_000);
    expect(r.posted[0]).toEqual({
      page: 'mock',
      msToBoot: 0,
      msToContent: 60,
      msToFrameParsed: 60,
    });
  });

  it('reports the time before its clock started beside the rest, when a tap says', () => {
    const posted: Array<Record<string, unknown>> = [];
    const frame = { dataset: {}, addEventListener: () => {} } as unknown as HTMLIFrameElement;
    const post = async (_path: string, init: RequestInit) => {
      posted.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return new Response('{}');
    };
    reportMockLoad(
      frame,
      'w-harbor',
      post,
      undefined,
      () => 20,
      () => 350,
    );
    vi.advanceTimersByTime(15_000);
    expect(posted[0]).toEqual({ page: 'mock', msToBoot: 20, msBeforeClock: 350 });
  });

  it('does not take the refusal of a frame asked for without a ticket for its load', () => {
    const r = rig();
    r.dataset[UNPROVEN] = '';
    r.at(300);
    r.load();
    expect(r.post).not.toHaveBeenCalled();
    delete r.dataset[UNPROVEN];
    r.at(700);
    r.say('frame-ready');
    r.at(800);
    r.load();
    expect(r.posted[0]).toMatchObject({ msToContent: 700, msToFrameLoad: 800 });
  });

  it('takes the load of a frame asked for without a ticket whose first word came after it', () => {
    const r = rig();
    r.dataset[UNPROVEN] = '';
    r.at(300);
    r.load();
    delete r.dataset[UNPROVEN];
    r.at(310);
    r.say('frame-start');
    r.say('frame-ready');
    vi.runAllTimers();
    expect(r.posted[0]).toMatchObject({ msToContent: 310, msToFrameLoad: 300 });
  });

  it('ignores words from any window but the frame, and words after it reported', () => {
    const r = rig();
    r.at(5);
    r.say('frame-ready', {});
    r.at(90);
    r.load();
    vi.runAllTimers();
    r.at(95);
    r.say('frame-ready');
    r.load();
    expect(r.post).toHaveBeenCalledTimes(1);
    expect(r.posted[0]?.msToContent).toBe(90);
  });
});

describe('starting the host as the page is parsed', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('runs once when the frame is added, and at once when it is there', async () => {
    let runs = 0;
    const run = () => {
      runs += 1;
    };
    whenParsed(document, 'iframe[data-cw-mock-frame]', run);
    document.body.append(document.createElement('p'));
    await vi.waitFor(() => expect(document.querySelector('p')).not.toBeNull());
    expect(runs).toBe(0);
    const frame = document.createElement('iframe');
    frame.setAttribute('data-cw-mock-frame', '');
    document.body.append(frame);
    await vi.waitFor(() => expect(runs).toBe(1));
    document.body.append(document.createElement('p'));
    whenParsed(document, 'iframe[data-cw-mock-frame]', run);
    expect(runs).toBe(2);
  });
});
