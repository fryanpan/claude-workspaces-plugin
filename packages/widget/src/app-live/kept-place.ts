/**
 * Where the reader was on an app's page, carried over a reload of its frame:
 * how far the page and the boxes inside it were scrolled, and the comment
 * panel with the thread open in it.
 *
 * It travels in `window.name`, beside what the widget is seeded with
 * (`frame-seed.ts`), because an opaque frame has no storage that lasts. The
 * bridge puts both into the page's `localStorage`, and `takeKept` removes
 * this one from there.
 */
import { SEEDED_KEYS, SEED_NAME, SEEN_PREFIX } from '../frame-seed.ts';
import { hostLists } from '../widget-host-list.ts';
import type { FeedbackWidgetEl } from '../widget.ts';

const KEY = 'cw:live';
const BOXES_MAX = 20;
/** How long the page gets to grow back to where it was scrolled. */
const RESTORE_MS = 2000;
const PANEL_MS = 10_000;

export interface Kept {
  /** The address this was kept for. */
  at: string;
  /** The stamp reloaded for, and when each recent reload was. */
  told?: string;
  reloads: number[];
  /** `[selector, left, top]`; an empty selector is the page itself. */
  scrolls: [string, number, number][];
  panel?: { thread: string | null };
}

const widgetOf = (document: Document): FeedbackWidgetEl | null =>
  document.querySelector<FeedbackWidgetEl>('claude-feedback-widget');

/** A selector that finds `el` again on the same page, or null. */
function pathTo(el: Element): string | null {
  const steps: string[] = [];
  for (let n: Element | null = el; n && n !== n.ownerDocument.body; n = n.parentElement) {
    if (n.id) return [`#${CSS.escape(n.id)}`, ...steps].join('>');
    const i = [...(n.parentElement?.children ?? [])].indexOf(n) + 1;
    steps.unshift(`:nth-child(${i})`);
    if (!n.parentElement) return null;
  }
  return ['body', ...steps].join('>');
}

/** Follow which boxes are scrolled, so a reload need not search the page. */
export function watchScroll(window: Window): () => Kept['scrolls'] {
  const boxes = new Set<Element>();
  window.document.addEventListener(
    'scroll',
    (ev) => {
      if (ev.target instanceof Element) boxes.add(ev.target);
    },
    { capture: true, passive: true },
  );
  return () => {
    const out: Kept['scrolls'] = [['', window.scrollX, window.scrollY]];
    for (const el of boxes) {
      if (!el.isConnected || (!el.scrollTop && !el.scrollLeft)) continue;
      const path = out.length <= BOXES_MAX ? pathTo(el) : null;
      if (path) out.push([path, el.scrollLeft, el.scrollTop]);
    }
    return out;
  };
}

/** The open comment panel, when the frame draws its own. */
export function panelNow(document: Document): Kept['panel'] {
  const el = widgetOf(document);
  const open = el?.shadow?.querySelector('.panel')?.classList.contains('open');
  return el && open && !hostLists() ? { thread: el.activeThread } : undefined;
}

/** Write what the next load of this frame starts from. */
export function leave(window: Window, kept: Kept): void {
  const seed: Record<string, string> = { [KEY]: JSON.stringify(kept) };
  try {
    const from = window.localStorage;
    for (let i = 0; i < from.length; i++) {
      const k = from.key(i) ?? '';
      const v = from.getItem(k);
      if (v !== null && (SEEDED_KEYS.includes(k) || k.startsWith(SEEN_PREFIX))) seed[k] = v;
    }
  } catch {}
  window.name = SEED_NAME + JSON.stringify(seed);
}

/** What the last load left for this address, once. The page's own script
 *  could have written it, so each part is checked. */
export function takeKept(window: Window, at: string): Kept | null {
  let d: Partial<Kept> | null;
  try {
    const raw = window.localStorage.getItem(KEY);
    if (raw === null) return null;
    window.localStorage.removeItem(KEY);
    d = JSON.parse(raw) as Partial<Kept> | null;
  } catch {
    return null;
  }
  if (d?.at !== at) return null;
  const list = <T>(v: unknown, ok: (x: unknown) => x is T): T[] =>
    Array.isArray(v) ? v.slice(0, BOXES_MAX + 1).filter(ok) : [];
  const num = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
  const scroll = (x: unknown): x is [string, number, number] =>
    Array.isArray(x) && typeof x[0] === 'string' && num(x[1]) && num(x[2]);
  const thread = d.panel?.thread;
  return {
    at,
    ...(typeof d.told === 'string' ? { told: d.told } : {}),
    reloads: list(d.reloads, num),
    scrolls: list(d.scrolls, scroll),
    ...(d.panel ? { panel: { thread: typeof thread === 'string' ? thread : null } } : {}),
  };
}

/** Scroll back, for as long as the page is still growing to its height, and
 *  no longer than the reader leaves it alone. */
function scrollBack(window: Window, scrolls: Kept['scrolls']): void {
  const until = window.performance.now() + RESTORE_MS;
  let taken = false;
  const take = (): void => {
    taken = true;
  };
  for (const type of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
    window.addEventListener(type, take, { capture: true, passive: true, once: true });
  }
  let left = scrolls;
  const step = (): void => {
    if (taken) return;
    left = left.filter(([path, x, y]) => {
      if (path === '') {
        window.scrollTo({ left: x, top: y, behavior: 'instant' });
        return Math.abs(window.scrollX - x) > 1 || Math.abs(window.scrollY - y) > 1;
      }
      let el: Element | null = null;
      try {
        el = window.document.querySelector(path);
      } catch {
        return false;
      }
      el?.scrollTo({ left: x, top: y, behavior: 'instant' });
      return !el || Math.abs(el.scrollLeft - x) > 1 || Math.abs(el.scrollTop - y) > 1;
    });
    if (left.length > 0 && window.performance.now() < until) window.setTimeout(step, 50);
  };
  step();
}

/** Open the panel again once its list is drawn. `mic.js` adds the list after
 *  the page has loaded, and the threads come with the doc after that. */
function panelBack(window: Window, thread: string | null): void {
  const until = window.performance.now() + PANEL_MS;
  const step = (): void => {
    if (hostLists()) return;
    const el = widgetOf(window.document);
    const listed = el?.shadow?.querySelector('.panel-threads [data-thread-id]');
    if (el?.listHook && (listed || thread === null)) {
      if (el.shadow?.querySelector('.panel')?.classList.contains('open')) return;
      el.activeThread = thread;
      el.togglePanel(true);
    } else if (window.performance.now() < until) window.setTimeout(step, 100);
  };
  step();
}

export function putBack(window: Window, kept: Kept): void {
  scrollBack(window, kept.scrolls);
  if (kept.panel) panelBack(window, kept.panel.thread);
}
