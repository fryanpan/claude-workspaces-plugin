/**
 * What `right-panel-browser-driver.ts` reads off each page, and the one
 * script it reads it with. Shared with `right-panel-browser.test.ts`, which
 * asserts on the JSON the driver prints.
 */

export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface Control {
  name: string;
  rect: Rect;
  onTop: boolean;
}

/** One reading of a page with the chat open, shut, or anywhere between. */
export interface PanelRead {
  button: Rect | null;
  pane: Rect | null;
  close: Rect | null;
  /** The close control is the topmost thing at its own centre. */
  closeOnTop: boolean;
  /** The bottom of the page's `[data-top-bar]`, or null with none on screen. */
  barBottom: number | null;
  /** The page's own body: the board's task, a doc's text, a mock's frame. */
  body: Rect | null;
  /** The page's rightmost control on screen above the line the panel starts
   *  on (the top bar's, or an open task's own header), and whether a tap at
   *  its centre reaches it. */
  above: Control | null;
  /** The page's rightmost control on screen below that line, beside the
   *  panel — the one the panel must not cover. */
  beside: Control | null;
  docked: boolean;
  /** How far the chat's list is scrolled, and how far it can be. */
  listScroll: { top: number; max: number };
  viewport: { width: number; height: number };
}

export interface SurfaceRun {
  surface: string;
  width: number;
  before: PanelRead;
  open: PanelRead;
  /** After the chat's list, the page and every scroller in it were scrolled. */
  scrolled: PanelRead;
  /** How many of the page's scrollers moved (the task, the doc, the page). */
  pageScrollers: number;
  closed: PanelRead;
}

/** The panel's tabs on a doc, read after each tap. */
export interface TabsRead {
  open: boolean;
  /** The tabs, in order, and which one is selected. */
  tabs: string[];
  selected: string[];
  /** On screen inside the panel: the doc's comments (or a mock's or an
   *  app's, listed by the host page), the chat's list. */
  comments: boolean;
  chat: boolean;
  /** On a mock or an app: the comments are showing, as the host bar's
   *  Comments button reports it. */
  frameView: boolean;
  /** The doc's comments drawer has moved into the panel: the doc's script
   *  has wired its Comments button and the chat has built the panel. */
  adopted: boolean;
  /** The doc's stored drawer choice (`doc/view-prefs.ts`), which the
   *  panel's Close sets as the drawer's own Close does. */
  drawerPref: string | null;
  /** Where each control is now, to tap. */
  at: {
    toggle: Rect | null;
    agent: Rect | null;
    comments: Rect | null;
    split: Rect | null;
    close: Rect | null;
  };
  docked: boolean;
}

export interface DocTabsRun {
  width: number;
  /** After the doc's Comments button, the agent button, the Comments tab,
   *  "Show both", and Close. */
  steps: Record<'comments' | 'agent' | 'back' | 'both' | 'closed', TabsRead>;
}

export interface FrameTabsRun {
  surface: string;
  width: number;
  /** After the agent button, the Comments tab, then the agent button again. */
  steps: Record<'chat' | 'comments' | 'back', TabsRead>;
}

export interface RightPanelRun {
  surfaces: SurfaceRun[];
  docTabs: DocTabsRun[];
  frameTabs: FrameTabsRun[];
}

export const TABS_READ = `(() => {
  const layer = document.querySelector('[data-lead-chat="layer"]');
  const sr = layer && layer.shadowRoot;
  const pane = sr && sr.querySelector('.lc-pane');
  for (const a of (pane && pane.getAnimations ? pane.getAnimations() : [])) a.finish();
  const box = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return r.width > 0 ? { left: r.left, top: r.top, width: r.width, height: r.height } : null; };
  const p = pane && !pane.hidden ? pane.getBoundingClientRect() : null;
  const inside = (el) => { const r = el && el.getBoundingClientRect(); return !!p && !!r && r.width > 0 && r.height > 20 && r.left >= p.left - 1 && r.right <= p.right + 1 && r.top >= p.top - 1 && r.bottom <= p.bottom + 1; };
  const tabs = sr ? [...sr.querySelectorAll('.rp-tab')] : [];
  const host = document.querySelector('[data-lead-chat="button"]');
  return {
    open: !!p,
    tabs: tabs.map((t) => t.dataset.tab),
    selected: tabs.filter((t) => t.getAttribute('aria-selected') === 'true').map((t) => t.dataset.tab),
    comments: inside(document.getElementById('threads-pane') || (layer && layer.querySelector(':scope > .frame-threads'))),
    chat: inside(sr && sr.querySelector('.lc-list')),
    drawerPref: sessionStorage.getItem('lf:drawer'),
    frameView: (document.querySelector('.cw-bar [data-cw-comments]') || { getAttribute: () => null }).getAttribute('aria-pressed') === 'true',
    at: {
      toggle: box(document.getElementById('toggle-threads')),
      agent: box(host && host.shadowRoot && host.shadowRoot.querySelector('button')),
      comments: box(sr && sr.querySelector('.rp-tab[data-tab="comments"]')),
      split: box(sr && sr.querySelector('.rp-split')),
      close: box(sr && sr.querySelector('.rp-close')),
    },
    docked: document.documentElement.hasAttribute('data-lc-docked'),
    adopted: !!document.querySelector('#shell[data-rp-comments]'),
  };
})()`;

/** Read through the chat layer's shadow root. `body` is the selector of the
 *  page's own body for this surface. */
export const panelRead = (body: string): string => `(() => {
  const host = document.querySelector('[data-lead-chat="button"]');
  const btn = host && host.shadowRoot && host.shadowRoot.querySelector('button');
  const layer = document.querySelector('[data-lead-chat="layer"]');
  const sr = layer && layer.shadowRoot;
  const pane = sr && sr.querySelector('.lc-pane');
  for (const a of (pane && pane.getAnimations ? pane.getAnimations() : [])) a.finish();
  const box = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; };
  const shown = (el) => !!el && !el.hidden && el.getBoundingClientRect().width > 0;
  const vw = document.documentElement.clientWidth, vh = innerHeight;
  const close = sr && sr.querySelector('.lc-close');
  let closeOnTop = false;
  if (shown(close)) {
    const r = close.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    const hit = x >= 0 && y >= 0 && x < vw && y < vh ? sr.elementFromPoint(x, y) : null;
    closeOnTop = !!hit && close.contains(hit) && document.elementFromPoint(x, y) === layer;
  }
  const bar = document.querySelector('[data-top-bar]');
  const br = bar && bar.getBoundingClientRect();
  // The page's controls on either side of the line the panel starts on: the
  // rightmost above it (the bar's), and the rightmost beside it.
  const split = shown(pane) ? pane.getBoundingClientRect().top : br && br.height > 0 ? br.bottom : 0;
  const pick = (above) => {
    let best = null;
    for (const el of document.querySelectorAll('button, a[href], input, select, textarea, iframe, [role="button"]')) {
      if (el.closest('[data-lead-chat]')) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 4 || r.height < 4 || r.left >= vw || r.right <= 0 || r.top >= vh || r.bottom <= 0) continue;
      if ((r.top + r.height / 2 < split) !== above) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.pointerEvents === 'none' || Number(cs.opacity) === 0) continue;
      if (best && r.right <= best.rect.left + best.rect.width) continue;
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      const hit = document.elementFromPoint(Math.min(x, vw - 1), Math.min(y, vh - 1));
      const onTop = !!hit && (el === hit || el.contains(hit));
      // Under the page's own layers (a menu, an open task over the board) it
      // is not the panel's to uncover; under the chat it counts, and fails.
      if (!onTop && hit !== layer) continue;
      best = {
        name: el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\\s+/).join('.') : ''),
        rect: box(el),
        onTop,
      };
    }
    return best;
  };
  const list = sr && sr.querySelector('.lc-list');
  return {
    button: shown(btn) ? box(btn) : null,
    pane: shown(pane) ? box(pane) : null,
    close: shown(close) ? box(close) : null,
    closeOnTop,
    barBottom: br && br.height > 0 && br.bottom > 0 ? br.bottom : null,
    body: box(document.querySelector(${JSON.stringify(body)})),
    above: pick(true),
    beside: pick(false),
    docked: document.documentElement.hasAttribute('data-lc-docked'),
    listScroll: list ? { top: list.scrollTop, max: list.scrollHeight - list.clientHeight } : { top: 0, max: 0 },
    viewport: { width: vw, height: vh },
  };
})()`;

/** Scroll every scroller on the page that is not the chat to its end, and
 *  the window; answers how many moved. */
export const SCROLL_PAGE = `(() => {
  let moved = 0;
  for (const el of document.querySelectorAll('*')) {
    if (el.closest('[data-lead-chat]')) continue;
    if (el.scrollHeight - el.clientHeight < 8) continue;
    const oy = getComputedStyle(el).overflowY;
    if (oy !== 'auto' && oy !== 'scroll') continue;
    // From the top, since the wheel before this may have left it at its end.
    el.scrollTop = 0;
    const top = el.scrollTop;
    el.scrollTop = el.scrollHeight;
    if (el.scrollTop !== top) moved++;
  }
  scrollTo(0, 0);
  const top = scrollY;
  scrollTo(0, document.documentElement.scrollHeight);
  if (scrollY !== top) moved++;
  return moved;
})()`;
