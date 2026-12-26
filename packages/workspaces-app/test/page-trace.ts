/**
 * What a page saw, for a browser driver whose wait ran out.
 *
 * A driver that gives up can say what it was waiting for; it cannot say
 * whether the click arrived, whether an answer came back late, or whether the
 * page was still loading. `tracePage` keeps that record inside the page from
 * its first script on, and `readTrace` hands it over when a wait is lost. The
 * record changes nothing the page does: every call goes through to the
 * browser's own, and listeners are passive and never stop an event.
 *
 * Times are ms since the epoch, so a page's lines sort against the driver's.
 */
import { type Cdp, withTimeout } from '../../../scripts/headless-chrome.ts';

/** The most lines one document keeps; the oldest go first. */
const KEEP = 400;

export const TRACE_SCRIPT = `(() => {
  if (window.top !== window || window.__cwTrace) return;
  const lines = (window.__cwTrace = []);
  const at = (t) => Math.round(performance.timeOrigin + (t ?? performance.now()));
  const add = (what, t) => {
    lines.push(at(t) + ' ' + what);
    if (lines.length > ${KEEP}) lines.shift();
  };
  const named = (n) => {
    if (!(n instanceof Element)) return String(n && n.nodeName);
    const cls = typeof n.className === 'string' && n.className ? '.' + n.className.trim().split(/\\s+/).join('.') : '';
    const row = n.closest('[data-href]');
    const r = n.getBoundingClientRect();
    return n.tagName.toLowerCase() + cls + ' [' + Math.round(r.top) + '..' + Math.round(r.bottom) + ']' +
      (row ? ' in ' + row.getAttribute('data-href') : '') + (n.isConnected ? '' : ' DETACHED');
  };
  const path = (u) => { try { const p = new URL(u, location.href); return p.pathname + p.search; } catch { return String(u); } };
  add('document ' + location.pathname + location.search, 0);
  for (const type of ['mousedown', 'mouseup', 'click', 'auxclick']) {
    window.addEventListener(type, (e) => {
      add(type + ' ' + e.button + (e.ctrlKey ? ' ctrl' : '') + (e.metaKey ? ' meta' : '') + (e.shiftKey ? ' shift' : '') +
        ' at ' + Math.round(e.clientX) + ',' + Math.round(e.clientY) + ' on ' + named(e.composedPath()[0]));
    }, { capture: true, passive: true });
  }
  for (const type of ['DOMContentLoaded', 'load', 'pagehide', 'visibilitychange']) {
    window.addEventListener(type, () => add(type + ' ' + document.visibilityState), true);
  }
  window.addEventListener('error', (e) => add('error ' + (e.message || 'loading ' + (e.target && (e.target.src || e.target.href)))), true);
  window.addEventListener('unhandledrejection', (e) => add('rejection ' + String(e.reason)));
  const open = window.open;
  window.open = function (...a) {
    const w = open.apply(this, a);
    add('window.open ' + path(a[0]) + ' active=' + (navigator.userActivation && navigator.userActivation.isActive));
    return w;
  };
  const doFetch = window.fetch;
  let n = 0;
  window.fetch = function (input, init) {
    const id = ++n;
    const url = path(typeof input === 'string' ? input : input.url ?? input);
    const verb = (init && init.method) || 'GET';
    let body = '';
    try { body = JSON.parse(init.body).action ?? ''; } catch {}
    add('fetch#' + id + ' ' + verb + ' ' + url + ' ' + body);
    const p = doFetch.apply(this, arguments);
    p.then((r) => add('fetch#' + id + ' answered ' + r.status), (e) => add('fetch#' + id + ' failed ' + String(e)));
    return p;
  };
  const ES = window.EventSource;
  if (ES) {
    window.EventSource = class extends ES {
      constructor(u, o) {
        super(u, o);
        add('stream asked ' + path(u));
        this.addEventListener('open', () => add('stream open ' + path(u)));
        this.addEventListener('error', () => add('stream error ' + path(u) + ' state=' + this.readyState));
      }
      addEventListener(type, fn, o) {
        const seen = (this.__cwSeen ??= new Set());
        if (!seen.has(type) && type !== 'open' && type !== 'error') {
          seen.add(type);
          super.addEventListener(type, () => add('frame ' + type));
        }
        super.addEventListener(type, fn, o);
      }
    };
  }
  const WS = window.WebSocket;
  window.WebSocket = class extends WS {
    constructor(u, p) {
      if (p === undefined) super(u); else super(u, p);
      let got = 0;
      add('socket asked ' + path(u));
      this.addEventListener('open', () => add('socket open ' + path(u)));
      this.addEventListener('close', (e) => add('socket closed ' + e.code + ' ' + path(u)));
      this.addEventListener('message', () => { if (++got <= 4) add('socket message ' + got + ' ' + path(u)); });
    }
  };
  try {
    new PerformanceObserver((l) => { for (const e of l.getEntries()) add('main thread busy for ' + Math.round(e.duration) + 'ms', e.startTime); })
      .observe({ type: 'longtask', buffered: true });
    new PerformanceObserver((l) => { for (const e of l.getEntries()) if (e.initiatorType === 'script' || e.initiatorType === 'other') add('loaded ' + path(e.name) + ' in ' + Math.round(e.duration) + 'ms', e.responseEnd); })
      .observe({ type: 'resource', buffered: true });
  } catch {}
  // A press and its release on two different nodes make no click on either.
  const rows = (list) => {
    const out = [];
    for (const n of list) {
      if (!(n instanceof Element)) continue;
      if (n.hasAttribute('data-href')) out.push(n.getAttribute('data-href'));
      for (const m of n.querySelectorAll('[data-href]')) out.push(m.getAttribute('data-href'));
    }
    return out;
  };
  new MutationObserver((all) => {
    const gone = rows(all.flatMap((m) => [...m.removedNodes]));
    const came = rows(all.flatMap((m) => [...m.addedNodes]));
    if (gone.length) add('rows removed ' + gone.length + ': ' + gone.slice(0, 6).join(' '));
    if (came.length) add('rows added ' + came.length + ': ' + came.slice(0, 6).join(' '));
  }).observe(document, { childList: true, subtree: true });
  try {
    new PerformanceObserver((l) => {
      for (const e of l.getEntries()) for (const s of e.sources ?? [])
        add('moved ' + Math.round(s.previousRect.top) + ' to ' + Math.round(s.currentRect.top) + ' ' + named(s.node), e.startTime);
    }).observe({ type: 'layout-shift', buffered: true });
  } catch {}
  let title;
  const titled = () => { if (document.title !== title) add('title ' + JSON.stringify(title = document.title)); };
  new MutationObserver(titled).observe(document, { childList: true, subtree: true, characterData: true });
})();`;

/** Keep the record on every page `cdp` loads from now on. */
export async function tracePage(cdp: Cdp): Promise<void> {
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: TRACE_SCRIPT });
}

/** The page's record so far, oldest first; a page that cannot answer says why. */
export async function readTrace(cdp: Cdp): Promise<string[]> {
  try {
    // Bounded: a page whose browser is gone never answers.
    const got = await withTimeout(
      cdp.evaluate(
        `(window.__cwTrace ?? ['no trace on ' + location.href]).concat(Math.round(performance.timeOrigin + performance.now()) + ' read, ' + document.readyState)`,
      ),
      5_000,
      'reading the trace',
    );
    return (got as string[]).slice().sort();
  } catch (e) {
    return [`the page gave no trace: ${String(e)}`];
  }
}

/** Write a page's record to stderr under `why`, one line per entry. */
export async function dumpTrace(cdp: Cdp, why: string): Promise<void> {
  const lines = await readTrace(cdp);
  process.stderr.write(`[page-trace] ${why}, at ${Date.now()}\n`);
  for (const l of lines) process.stderr.write(`[page-trace]   ${l}\n`);
}
