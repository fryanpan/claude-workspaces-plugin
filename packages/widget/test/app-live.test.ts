/**
 * An attached app's page that hears it changed (`src/app-live/`): when it
 * reloads, when it asks the reader instead, and what it carries over. The
 * stream and the reload are stand-ins; `app-live-browser.test.ts` has the
 * real ones.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startAppLive } from '../src/app-live/app-live.ts';
import { leave, takeKept } from '../src/app-live/kept-place.ts';
import { OWN_LINK_EVENT, hasOwnLink, noteOwnLink } from '../src/app-live/own-link.ts';
import {
  type PageFrame,
  RELOADS_MAX,
  pageVersion,
  readFrame,
} from '../src/app-live/page-version.ts';

const WATCH = '/workspaces/w-1/apps/d-1/?cw-watch=1';
const LINE = '[data-cw-page-changed]';

class Stream {
  static made: Stream[] = [];
  closed = false;
  private hear: ((ev: MessageEvent) => void) | null = null;
  constructor(readonly url: string) {
    Stream.made.push(this);
  }
  addEventListener(type: string, fn: (ev: MessageEvent) => void): void {
    if (type === 'app.page') this.hear = fn;
  }
  close(): void {
    this.closed = true;
  }
  say(frame: PageFrame): void {
    this.hear?.(new MessageEvent('app.page', { data: JSON.stringify(frame) }));
  }
}

const mine = window as Window & { cwOwnLink?: boolean };
let left: Array<string | null> = [];

function start(seen = 's1'): Stream {
  startAppLive(window as Window & typeof globalThis, { watch: WATCH, seen }, (a) => left.push(a));
  return Stream.made.at(-1) as Stream;
}

/** An event the reader made, which a script cannot make. */
function byReader(el: Element, type: string): void {
  const ev = new Event(type, { bubbles: true, composed: true });
  Object.defineProperty(ev, 'isTrusted', { value: true });
  el.dispatchEvent(ev);
}

beforeEach(() => {
  Stream.made = [];
  left = [];
  vi.stubGlobal('EventSource', Stream);
  history.replaceState(null, '', '/workspaces/w-1/apps/d-1/?a=1&cw-frame=1#map');
  document.body.innerHTML = '<input id="name" value="Alice"><button id="b">Go</button>';
});

afterEach(() => {
  // Retires the page this test started.
  window.dispatchEvent(new Event(OWN_LINK_EVENT));
  mine.cwOwnLink = undefined;
  window.name = '';
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('a page that hears a version', () => {
  it('stays for its own and reloads once for another', () => {
    const s = start();
    expect(s.url).toBe(WATCH);
    s.say({ stamp: 's1' });
    expect(left).toEqual([]);
    s.say({ stamp: 's2' });
    s.say({ stamp: 's3' });
    expect(left).toEqual([null]);
    expect(s.closed).toBe(true);
  });

  it('puts the frame flag back on an address whose page dropped it', () => {
    history.replaceState(null, '', '/workspaces/w-1/apps/d-1/?a=1#map');
    start().say({ stamp: 's2' });
    expect(left).toEqual(['/workspaces/w-1/apps/d-1/?a=1&cw-frame=1#map']);
  });

  it('takes the first files it hears of as its own', () => {
    const s = start();
    s.say({ now: { js: 'f1' }, files: {} });
    s.say({ stamp: 's1', now: { js: 'f1' }, files: { js: 'f1', gone: '' } });
    expect(left).toEqual([]);
    s.say({ stamp: 's1', now: { js: 'f1', gone: 'g1' }, files: { js: 'f1', gone: 'g1' } });
    expect(left).toEqual([null]);
  });

  it('reloads for a script saved before the server believed in any version of it', () => {
    const s = start();
    s.say({ now: { js: 'f1' }, files: {} });
    s.say({ stamp: 's1', now: { js: 'f2' }, files: { js: 'f2' } });
    expect(left).toEqual([null]);
  });

  it('is not listening while its tab is hidden, and is again on return', () => {
    const first = start();
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(first.closed).toBe(true);
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(Stream.made).toHaveLength(2);
    hidden.mockRestore();
  });
});

describe('a reader in the middle of something', () => {
  const asks = (s: Stream): void => {
    s.say({ stamp: 's2' });
    expect(left).toEqual([]);
    expect(document.querySelectorAll(LINE)).toHaveLength(1);
  };

  it('is shown one line, whose button reloads, and keeps a field they changed', () => {
    const s = start();
    const field = document.querySelector('#name') as HTMLInputElement;
    byReader(field, 'focusin');
    field.value = 'Bob';
    byReader(field, 'input');
    asks(s);
    s.say({ stamp: 's3' });
    const line = document.querySelector(LINE) as HTMLElement;
    expect(document.querySelectorAll(LINE)).toHaveLength(1);
    expect(line.shadowRoot?.querySelector('[role=status]')?.textContent).toBe(
      'This page changed.Reload',
    );
    line.shadowRoot?.querySelector('button')?.click();
    expect(left).toEqual([null]);
  });

  it('is not asked about a field put back as it was, or one a script filled in', () => {
    const s = start();
    const field = document.querySelector('#name') as HTMLInputElement;
    field.value = 'Bob';
    field.dispatchEvent(new Event('input', { bubbles: true }));
    byReader(field, 'focusin');
    field.value = 'Bobby';
    byReader(field, 'input');
    field.value = 'Bob';
    byReader(field, 'input');
    s.say({ stamp: 's2' });
    expect(left).toEqual([null]);
  });

  it('is asked while a comment is being written', () => {
    const s = start();
    const widget = document.createElement('claude-feedback-widget');
    widget.attachShadow({ mode: 'open' }).innerHTML = '<div class="composer"></div>';
    document.body.append(widget);
    asks(s);
  });

  it('is asked while a frame inside the page has the focus', () => {
    const s = start();
    const inner = document.createElement('iframe');
    document.body.append(inner);
    vi.spyOn(document, 'activeElement', 'get').mockReturnValue(inner);
    asks(s);
  });

  it('can press again when the page asked about leaving and they stayed', () => {
    vi.useFakeTimers();
    const s = start();
    s.say({ stamp: 's2' });
    expect(left).toEqual([null]);
    vi.advanceTimersByTime(5000);
    expect(window.name).toBe('');
    const next = Stream.made.at(-1) as Stream;
    expect(next).not.toBe(s);
    next.say({ stamp: 's3' });
    expect(left).toEqual([null]);
    const line = document.querySelector(LINE) as HTMLElement;
    line.shadowRoot?.querySelector('button')?.click();
    expect(left).toEqual([null, null]);
  });

  it('is asked while the app is talking with them', () => {
    const s = start();
    vi.stubGlobal('cwAppVoiceBusy', () => true);
    asks(s);
  });

  it('sees the line go when the page is put back to their version', () => {
    const s = start();
    const field = document.querySelector('#name') as HTMLInputElement;
    byReader(field, 'focusin');
    field.value = 'Bob';
    byReader(field, 'input');
    asks(s);
    // Says nothing of the page, so the line stays.
    s.say({ files: {} });
    expect(document.querySelector(LINE)).not.toBeNull();
    s.say({ stamp: 's1' });
    expect(document.querySelector(LINE)).toBeNull();
  });
});

describe('what a reload carries', () => {
  it("is the reader's name, the version left for and nothing else of the page's storage", () => {
    localStorage.setItem('feedback-user-name', 'Alice');
    localStorage.setItem('theirs', 'x');
    start().say({ stamp: 's2' });
    const seed = JSON.parse(window.name.replace('cw-mock:', '')) as Record<string, string>;
    expect(Object.keys(seed).sort()).toEqual(['cw:live', 'feedback-user-name']);
    localStorage.setItem('cw:live', seed['cw:live'] as string);
    const at = '/workspaces/w-1/apps/d-1/?a=1&cw-frame=1';
    expect(takeKept(window, at)).toMatchObject({ at, told: 's2', reloads: [expect.any(Number)] });
    expect(localStorage.getItem('cw:live')).toBeNull();
  });

  it('is dropped for another address, and for anything that is not ours', () => {
    const put = (v: unknown) => localStorage.setItem('cw:live', JSON.stringify(v));
    put({ at: '/a', reloads: [], scrolls: [] });
    expect(takeKept(window, '/b')).toBeNull();
    put({ at: '/a', reloads: ['x', 5], scrolls: [['', 0, 9], ['#x', 'y', 1], 7], told: 4 });
    expect(takeKept(window, '/a')).toEqual({ at: '/a', reloads: [5], scrolls: [['', 0, 9]] });
  });

  it('asks the reader after ten in a minute', () => {
    const now = Date.now();
    leave(window, {
      at: '/workspaces/w-1/apps/d-1/?a=1&cw-frame=1',
      reloads: Array.from({ length: RELOADS_MAX }, () => now),
      scrolls: [],
    });
    const seed = JSON.parse(window.name.replace('cw-mock:', '')) as Record<string, string>;
    localStorage.setItem('cw:live', seed['cw:live'] as string);
    start().say({ stamp: 's2' });
    expect(left).toEqual([]);
    expect(document.querySelector(LINE)).not.toBeNull();
  });
});

describe('a page with a connection of its own', () => {
  const at = (path: string) => new URL(path, 'http://harborlight.test');

  it('is left alone from the moment it opens one', () => {
    const s = start();
    noteOwnLink(window as Window & typeof globalThis, at('/workspaces/w-1/apps/d-1/?token=x'));
    expect(s.closed).toBe(true);
    s.say({ stamp: 's2' });
    expect(left).toEqual([]);
  });

  it('is never listened to when it opened one first', () => {
    noteOwnLink(window as Window & typeof globalThis, at('/workspaces/w-1/apps/d-1/__reload'));
    start();
    expect(Stream.made).toEqual([]);
  });

  it("is not one that holds only the board's connections or this one", () => {
    const w = window as Window & typeof globalThis;
    noteOwnLink(w, at('/workspaces/w-1/docs/d-1/ws'));
    noteOwnLink(w, at(WATCH));
    expect(hasOwnLink(window)).toBe(false);
  });
});

describe('the version', () => {
  it('is not left for twice when the app answers this browser differently', () => {
    const v = pageVersion('mine', 'theirs');
    expect(v.changed({ stamp: 'theirs' })).toBe(false);
    expect(v.changed({ stamp: 'newer' })).toBe(true);
    expect(v.changed({ stamp: 'theirs' })).toBe(true);
  });

  it('is read only from a frame of the right shape', () => {
    expect(readFrame('{"stamp":"a","files":3,"now":{"x":"1","y":2}}')).toEqual({
      stamp: 'a',
      now: { x: '1' },
    });
    for (const bad of ['null', '7', '{', undefined]) expect(readFrame(bad)).toBeNull();
  });
});
