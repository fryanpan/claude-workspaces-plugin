/**
 * The right panel every page shares: one frame on the right edge that holds
 * one or more modules — the lead chat, a doc's comments — with a tab for
 * each, "Show both" to stack them, and one Close for the whole panel (Bryan,
 * 5 Nov: "one component draws the right panel on every page").
 *
 * This draws the strip and the modules' bodies inside a frame it is handed,
 * and decides which module shows. It does not place the frame: the lead
 * chat's placer docks it on a wide screen and makes it a sheet on a narrow
 * one (`lead-chat/lead-chat-place.ts`), so every module gets the same top
 * edge, width, resize grip and keyboard handling.
 *
 * A module is "on" while it has asked to be shown: the chat while its mount
 * holds it open, the comments while the page's Comments button holds them
 * open. The panel is open while any module is on. One tab shows at a time —
 * the one shown last — unless "Show both" stacks every module; a module that
 * goes off ends the stack. A module whose body lives outside the frame's
 * shadow root (the doc's comments, styled by the page) is slotted in by name.
 */
import { RIGHT_PANEL_STYLES } from './right-panel-styles.ts';

export { RIGHT_PANEL_STYLES };

export interface PanelModule {
  id: string;
  label: string;
  /** An inline SVG, drawn before the label. */
  icon: string;
  /** What the module draws: an element of the frame's own, or the name of
   *  the slot its light-DOM body is assigned to. */
  body: HTMLElement | { slot: string };
  /** Where its tab sits: lower first. The page's own module (comments) goes
   *  before the chat, which every page has. Unset is last. */
  rank?: number;
  /** The module shows somewhere other than this panel — a mock's comments,
   *  drawn by the widget inside its frame. Its tab calls this and the module
   *  never turns on here, and "Show both" leaves it out. */
  choose?: () => void;
}

export interface RightPanel {
  /** The tab strip, which the frame puts first. */
  strip: HTMLElement;
  /** Closes the panel, every module with it. */
  close: HTMLButtonElement;
  split: HTMLButtonElement;
  add(m: PanelModule): void;
  has(id: string): boolean;
  /** The module asks to be shown, or no longer to be. */
  setOn(id: string, on: boolean): void;
  isOn(id: string): boolean;
  /** Bring an "on" module's tab forward, ending a stack. */
  select(id: string): void;
  /** The module is on screen now. */
  showing(id: string): boolean;
  /** Any module is on, so the frame is open. */
  open(): boolean;
  /** The count beside a module's tab; empty hides it. */
  setCount(id: string, n: string): void;
  /** Called after anything above changed what shows. */
  onChange(fn: () => void): () => void;
}

export interface RightPanelOpts {
  doc: Document;
  /** Where the modules' bodies go, after the strip. */
  frame: HTMLElement;
  /** A tab was tapped, or "Show both", for a module that is off. The chat
   *  opens through its mount, so its listening starts the way a tap on the
   *  agent button starts it; a module with no handler is simply turned on. */
  want?: (id: string) => boolean;
}

/** The speech bubble the Comments tab wears, on every page. */
export const COMMENTS_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>';
const SPLIT_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="2"/><path d="M4 12h16"/></svg>';
const CLOSE_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';

export function createRightPanel(opts: RightPanelOpts): RightPanel {
  const { doc, frame } = opts;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string) => {
    const e = doc.createElement(tag);
    e.className = cls;
    return e;
  };
  const strip = el('header', 'rp-head');
  const tabs = el('div', 'rp-tabs');
  tabs.setAttribute('role', 'tablist');
  const split = el('button', 'lc-icon rp-icon rp-split');
  split.type = 'button';
  split.innerHTML = SPLIT_ICON;
  const close = el('button', 'lc-icon rp-icon lc-close rp-close');
  close.type = 'button';
  close.setAttribute('aria-label', 'Close');
  close.title = 'Close';
  close.innerHTML = CLOSE_ICON;
  strip.append(tabs, split, close);

  interface Entry {
    m: PanelModule;
    tab: HTMLButtonElement;
    count: HTMLElement;
    section: HTMLElement;
  }
  const mods: Entry[] = [];
  const on = new Set<string>();
  let current: string | null = null;
  let stacked = false;
  const fns = new Set<() => void>();

  const entry = (id: string): Entry | undefined => mods.find((x) => x.m.id === id);
  /** The modules that draw here; one whose tab only points elsewhere is not. */
  const here = (): Entry[] => mods.filter((x) => !x.m.choose);
  /** On screen now: on, and either in front or stacked with the others. */
  const isShown = (id: string): boolean =>
    on.has(id) && ((stacked && here().length > 1) || current === id);
  const turnOn = (id: string): void => {
    if (on.has(id) || entry(id)?.m.choose) return;
    if (!opts.want?.(id)) setOn(id, true);
  };

  const draw = (): void => {
    const both = stacked && here().length > 1;
    frame.classList.toggle('rp-only', mods.length === 1);
    frame.classList.toggle('rp-stacked', both);
    for (const x of mods) {
      x.section.hidden = !isShown(x.m.id);
      x.tab.setAttribute('aria-selected', String(!both && current === x.m.id));
      x.tab.tabIndex = !both && current !== x.m.id ? 0 : -1;
    }
    split.hidden = here().length < 2;
    split.setAttribute('aria-pressed', String(both));
    const say = both ? 'One at a time' : 'Show both';
    split.title = say;
    split.setAttribute('aria-label', say);
    for (const fn of fns) fn();
  };

  function setOn(id: string, want: boolean): void {
    const x = entry(id);
    if (!x || x.m.choose || on.has(id) === want) return;
    if (want) {
      on.add(id);
      if (!stacked) current = id;
    } else {
      on.delete(id);
      stacked = false;
      if (current === id) current = mods.find((x) => on.has(x.m.id))?.m.id ?? null;
    }
    draw();
  }

  split.addEventListener('click', () => {
    if (stacked) {
      stacked = false;
      draw();
      return;
    }
    stacked = true;
    for (const x of mods) turnOn(x.m.id);
    draw();
  });
  close.addEventListener('click', () => {
    stacked = false;
    for (const x of mods) setOn(x.m.id, false);
  });

  return {
    strip,
    close,
    split,
    add(m) {
      if (entry(m.id)) return;
      const tab = el('button', 'rp-tab');
      tab.type = 'button';
      tab.setAttribute('role', 'tab');
      tab.dataset.tab = m.id;
      const count = el('span', 'rp-n');
      count.hidden = true;
      tab.innerHTML = m.icon;
      tab.append(doc.createTextNode(m.label), count);
      const section = el('section', 'rp-mod');
      section.dataset.mod = m.id;
      section.setAttribute('aria-label', m.label);
      const head = el('div', 'rp-mod-head');
      head.textContent = m.label;
      section.append(head);
      // An element has a `slot` property of its own, so ask for a node.
      if ('nodeType' in m.body) section.append(m.body);
      else {
        const slot = doc.createElement('slot');
        slot.name = m.body.slot;
        section.append(slot);
      }
      section.hidden = true;
      tab.addEventListener('click', () => {
        if (m.choose) {
          m.choose();
          return;
        }
        stacked = false;
        if (on.has(m.id)) {
          current = m.id;
          draw();
        } else turnOn(m.id);
      });
      // In rank order; a later module's section goes beside the others,
      // ahead of anything the frame holds after them (the chat's overlays).
      const rank = (x: Entry): number => x.m.rank ?? Number.POSITIVE_INFINITY;
      const next = mods.find((x) => rank(x) > (m.rank ?? Number.POSITIVE_INFINITY));
      const lastMod = mods.at(-1);
      tabs.insertBefore(tab, next?.tab ?? null);
      if (next) frame.insertBefore(section, next.section);
      else if (lastMod) lastMod.section.after(section);
      else frame.append(section);
      const entryNew = { m, tab, count, section };
      mods.splice(next ? mods.indexOf(next) : mods.length, 0, entryNew);
      draw();
    },
    has: (id) => !!entry(id),
    setOn,
    isOn: (id) => on.has(id),
    select(id) {
      if (!on.has(id)) return;
      stacked = false;
      current = id;
      draw();
    },
    showing: isShown,
    open: () => on.size > 0,
    setCount(id, n) {
      const x = entry(id);
      if (!x) return;
      x.count.textContent = n;
      x.count.hidden = !n || n === '0';
    },
    onChange(fn) {
      fns.add(fn);
      return () => fns.delete(fn);
    },
  };
}
