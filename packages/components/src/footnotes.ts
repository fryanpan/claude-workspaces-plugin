/**
 * Footnotes on a published page that look and work like the notes in a
 * Workspaces doc. `mountFootnotes()` upgrades a plain page:
 *
 *   <p>A fact.<sup class="fn"><a href="#fn-a" id="fnref-a">1</a></sup></p>
 *   <ol class="fn-list"><li id="fn-a">The source.</li></ol>
 *
 *  - Where the page leaves room to the right of the text, each note is one
 *    grey line in that margin beside its marker, joined to it by a leader. A
 *    tap on the line or the marker opens that note in full, and closes
 *    whichever was open.
 *  - Elsewhere, on a phone or in a full-width layout, a marker opens its note
 *    in a popover under the paragraph, so nothing moves.
 *
 * The list at the end folds behind a "Show all N sources" line. With no
 * script, or in a browser too old for the styles, the page stays as written:
 * a marker jumps to its note. The look is `footnote-css.ts`, which the
 * board's docs are drawn with too.
 */
import { isUnsureNote } from '@claude-workspaces/core/footnotes';
import { PAGE_NOTE_CSS } from './footnote-css.ts';
import { type Marker, type PageNote, noteContent, notesOf, textRoot } from './footnote-page.ts';

export interface FootnotesOptions {
  /** Where to look for `ol.fn-list` and its markers; the whole page. */
  within?: ParentNode;
  /** The column of text the notes sit beside. Without it, the article or
   *  main element the markers are in. */
  root?: HTMLElement;
  /** `false` leaves the list at the end open. */
  foldList?: boolean;
}

/** The margin as the board lays it out: the gutter the leaders cross, the
 *  column, and the gap between two notes. */
const GUTTER = 16;
const COLUMN_MAX = 260;
const COLUMN_MIN = 170;
const GAP = 8;
/** Kept clear at the window's edge. */
const EDGE = 8;
/** How far down a note its leader lands. */
const LEADER_DROP = 12;

const SVG = 'http://www.w3.org/2000/svg';
const STYLE_MARK = 'data-cw-components-footnotes';

/** One note as drawn. */
interface Drawn extends PageNote {
  unsure: boolean;
  caption: HTMLElement;
  leader: SVGLineElement;
}

const mounted = new WeakMap<HTMLElement, () => void>();

/** Upgrade every footnote list on the page. Returns the cleanup, which leaves
 *  the page as it was. Calling it again for a list already upgraded changes
 *  nothing. */
export function mountFootnotes(options: FootnotesOptions = {}): () => void {
  const within = options.within ?? document;
  const stops: Array<() => void> = [];
  // The styles nest under one class, which older browsers cannot read.
  if (!CSS.supports('selector(&)')) return () => {};
  for (const list of within.querySelectorAll<HTMLElement>('ol.fn-list')) {
    const held = mounted.get(list);
    if (held) {
      stops.push(held);
      continue;
    }
    const notes = notesOf(list, within);
    if (notes.length === 0) continue;
    const stop = mountList(list, notes, options);
    const once = () => {
      if (mounted.get(list) !== once) return;
      mounted.delete(list);
      stop();
    };
    mounted.set(list, once);
    stops.push(once);
  }
  return () => {
    for (const stop of stops) stop();
  };
}

function ensureStyles(): void {
  if (document.head.querySelector(`style[${STYLE_MARK}]`)) return;
  const style = document.createElement('style');
  style.setAttribute(STYLE_MARK, '');
  style.textContent = PAGE_NOTE_CSS;
  document.head.append(style);
}

/** Put `list` behind a summary line; the returned function puts it back. */
function foldList(list: HTMLElement, signal: AbortSignal): () => void {
  const fold = document.createElement('details');
  fold.className = 'cw-fn-sources';
  const summary = document.createElement('summary');
  const count = list.children.length;
  summary.textContent = count === 1 ? 'Show the source' : `Show all ${count} sources`;
  list.before(fold);
  fold.append(summary, list);
  // A link straight to a note, and a printout, show the list.
  let target: Element | null = null;
  try {
    target = document.getElementById(decodeURIComponent(location.hash.slice(1)));
  } catch {}
  if (target && list.contains(target)) fold.open = true;
  let wasOpen = fold.open;
  addEventListener(
    'beforeprint',
    () => {
      wasOpen = fold.open;
      fold.open = true;
    },
    { signal },
  );
  addEventListener(
    'afterprint',
    () => {
      fold.open = wasOpen;
    },
    { signal },
  );
  return () => {
    fold.before(list);
    fold.remove();
  };
}

/** Where `root`'s text runs, inside its padding, in window coordinates. */
function textBox(root: HTMLElement): { left: number; right: number } {
  const box = root.getBoundingClientRect();
  const style = getComputedStyle(root);
  const px = (v: string) => Number.parseFloat(v) || 0;
  return {
    left: box.left + px(style.borderLeftWidth) + px(style.paddingLeft),
    right: box.right - px(style.borderRightWidth) - px(style.paddingRight),
  };
}

/** The bands of the page, in `root`'s own coordinates, where something in
 *  the text reaches past `right` into the margin: a wide figure or table. */
function wideBands(
  root: HTMLElement,
  margin: HTMLElement,
  right: number,
  originY: number,
): Array<[number, number]> {
  const bands: Array<[number, number]> = [];
  for (const el of root.querySelectorAll(
    'figure, img, svg, iframe, video, canvas, table, pre, aside, div',
  )) {
    if (margin.contains(el) || el.contains(margin) || el.classList.contains('cw-fn-pop')) continue;
    const box = el.getBoundingClientRect();
    if (box.height === 0 || box.right <= right + GUTTER) continue;
    // A wide wrapper around the text itself is not in the way of its notes.
    if (el.matches('div, aside') && el.querySelector('sup.fn')) continue;
    bands.push([box.top - originY - GAP, box.bottom - originY + GAP]);
  }
  return bands.sort((a, b) => a[0] - b[0]);
}

function mountList(list: HTMLElement, pageNotes: PageNote[], options: FootnotesOptions) {
  ensureStyles();
  const controller = new AbortController();
  const { signal } = controller;
  const root = options.root ?? textRoot(list, pageNotes);
  // The margin is placed against the text, so the text has to be positioned.
  const positioned = getComputedStyle(root).position === 'static';
  root.classList.add('cw-fn-page');
  if (positioned) root.classList.add('cw-fn-positioned');

  const margin = document.createElement('div');
  margin.className = 'cw-fn-margin';
  margin.hidden = true;
  const leaders = document.createElementNS(SVG, 'svg');
  leaders.setAttribute('class', 'cw-fn-leaders');
  leaders.setAttribute('aria-hidden', 'true');
  margin.append(leaders);

  const pop = document.createElement('div');
  pop.className = 'cw-fn-pop';
  pop.setAttribute('role', 'note');
  pop.setAttribute('popover', 'auto');
  const canPop = typeof pop.showPopover === 'function';

  const notes: Drawn[] = pageNotes.map((note) => {
    const unsure = isUnsureNote(note.item.textContent ?? '');
    const caption = document.createElement('div');
    caption.className = 'cw-fn-note';
    caption.setAttribute('role', 'note');
    caption.dataset.cwFnN = note.n;
    caption.append(noteContent(note));
    margin.append(caption);
    const leader = document.createElementNS(SVG, 'line');
    leader.setAttribute('class', `cw-leader ${unsure ? 'cw-leader-fn-unsure' : 'cw-leader-fn'}`);
    leaders.append(leader);
    return { ...note, unsure, caption, leader };
  });
  root.append(margin);
  if (canPop) root.append(pop);

  let inMargin = false;
  /** The caption drawn in full. */
  let expanded: Drawn | null = null;
  /** The marker whose popover is open. */
  let popFor: { note: Drawn; marker: Marker } | null = null;
  /** The marker under a press that began with its own popover open. The
   *  press closes the popover before the click arrives. */
  let pressed: Marker | null = null;

  function setExpanded(note: Drawn, marker: Marker, on: boolean): void {
    if (inMargin || canPop) marker.link.setAttribute('aria-expanded', String(on));
    else marker.link.removeAttribute('aria-expanded');
    note.caption.classList.toggle('cw-fn-note-open', expanded === note);
  }

  function reflect(): void {
    for (const note of notes) {
      for (const marker of note.markers) {
        setExpanded(note, marker, inMargin ? expanded === note : popFor?.marker === marker);
      }
      // A link past the end of a cut line is not a stop for the Tab key.
      for (const link of note.caption.querySelectorAll('a')) {
        link.tabIndex = expanded === note ? 0 : -1;
      }
    }
  }

  function expand(note: Drawn | null): void {
    if (expanded === note) return;
    const leaving = expanded;
    expanded = note;
    if (leaving?.caption.contains(document.activeElement)) leaving.markers[0]?.link.focus();
    reflect();
    layout();
  }

  function layout(): void {
    const text = textBox(root);
    const room = document.documentElement.clientWidth - text.right - GUTTER - EDGE;
    const fits = room >= COLUMN_MIN;
    if (fits !== inMargin) {
      inMargin = fits;
      margin.hidden = !fits;
      expanded = null;
      if (fits && popFor) pop.hidePopover();
      reflect();
    }
    if (!inMargin) {
      if (popFor) placePop(popFor.marker);
      return;
    }
    const box = root.getBoundingClientRect();
    const originX = box.left + root.clientLeft;
    const originY = box.top + root.clientTop;
    margin.style.left = `${text.right - originX + GUTTER}px`;
    margin.style.width = `${Math.min(COLUMN_MAX, room)}px`;
    const bands = wideBands(root, margin, text.right, originY);
    // Read every box before moving any.
    const read = notes.map((note) => {
      const first = note.markers[0];
      const shown = first !== undefined && first.link.getClientRects().length > 0;
      // The marker's own box has no size, so its top is the line's baseline.
      const anchor = shown ? first.sup.getBoundingClientRect().top - originY : 0;
      return { note, shown, anchor, height: note.caption.offsetHeight };
    });
    let floor = Number.NEGATIVE_INFINITY;
    for (const { note, shown, anchor, height } of read) {
      note.caption.style.visibility = shown ? '' : 'hidden';
      note.leader.style.visibility = shown ? '' : 'hidden';
      if (!shown) continue;
      let y = Math.max(anchor, floor);
      for (const [top, bottom] of bands) if (y < bottom && y + height > top) y = bottom;
      floor = y + height + GAP;
      note.caption.style.top = `${y}px`;
      const ends = { x1: -GUTTER, y1: anchor, x2: 4, y2: y + LEADER_DROP };
      for (const [name, at] of Object.entries(ends)) note.leader.setAttribute(name, String(at));
    }
  }

  /** Under the marker's paragraph, where it covers only what comes after; in
   *  a paragraph that runs off the window, beside the marker's own line. */
  function placePop({ link }: Marker): void {
    const text = textBox(root);
    const view = { width: document.documentElement.clientWidth, height: innerHeight };
    const left = Math.max(EDGE, text.left);
    const right = Math.min(view.width - EDGE, text.right);
    pop.style.width = `${right - left}px`;
    const { offsetWidth: width, offsetHeight: height } = pop;
    const mark = link.getBoundingClientRect();
    const block = (
      link.closest('p, li, dd, td, th, blockquote, figcaption, h1, h2, h3, h4') ?? link
    ).getBoundingClientRect();
    const under = [block.bottom + 4, mark.bottom + 6].find((y) => y + height <= view.height - EDGE);
    const above = mark.top - 6 - height;
    const top = under ?? (above >= 0 ? above : mark.bottom + 6);
    pop.style.top = `${top + scrollY}px`;
    pop.style.left = `${Math.max(left, Math.min(mark.left - 16, right - width)) + scrollX}px`;
  }

  function openPop(note: Drawn, marker: Marker): void {
    if (popFor) pop.hidePopover();
    pop.dataset.cwFnN = note.n;
    pop.classList.toggle('cw-fn-pop-unsure', note.unsure);
    pop.replaceChildren(noteContent(note));
    // `source` puts the note's links next in the Tab order after the marker.
    (pop.showPopover as (options?: { source: HTMLElement }) => void)({ source: marker.link });
    popFor = { note, marker };
    pop.scrollTop = 0;
    placePop(marker);
    reflect();
  }

  function light(note: Drawn, on: boolean): void {
    note.caption.classList.toggle('cw-fn-note-on', on);
    for (const { link } of note.markers) link.classList.toggle('cw-fn-mark-on', on);
  }

  for (const note of notes) {
    for (const marker of note.markers) {
      const { sup, link } = marker;
      sup.classList.add('cw-fn-sup');
      link.classList.add('cw-fn-mark');
      link.addEventListener(
        'pointerdown',
        () => {
          pressed = popFor?.marker === marker ? marker : null;
        },
        { signal },
      );
      link.addEventListener(
        'click',
        (e) => {
          // A modified click opens a tab, as on any link.
          if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
          if (!inMargin && !canPop) return;
          e.preventDefault();
          if (inMargin) {
            expand(expanded === note ? null : note);
            return;
          }
          const wasOpen = popFor?.marker === marker || (e.detail > 0 && pressed === marker);
          pressed = null;
          if (wasOpen) {
            if (popFor) pop.hidePopover();
          } else openPop(note, marker);
        },
        { signal },
      );
    }
    for (const el of [note.caption, ...note.markers.map((m) => m.link)]) {
      for (const on of ['mouseenter', 'focusin']) {
        el.addEventListener(on, () => light(note, true), { signal });
      }
      for (const off of ['mouseleave', 'focusout']) {
        el.addEventListener(off, () => light(note, false), { signal });
      }
    }
    note.caption.addEventListener(
      'click',
      (e) => {
        const open = expanded === note;
        // A link in an open note is followed; in a one-line note the tap is a
        // request to read the note first.
        if (open && (e.target as Element).closest('a')) return;
        // Selecting an open note's words to copy them leaves it open.
        if (open && String(getSelection())) return;
        e.preventDefault();
        expand(open ? null : note);
      },
      { signal },
    );
  }

  pop.addEventListener(
    'beforetoggle',
    (e) => {
      if ((e as ToggleEvent).newState !== 'closed') return;
      popFor = null;
      reflect();
    },
    { signal },
  );
  document.addEventListener(
    'click',
    (e) => {
      const at = e.target as Element;
      if (!expanded || margin.contains(at) || at.closest('.cw-fn-mark')) return;
      expand(null);
    },
    { signal },
  );
  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Escape') expand(null);
    },
    { signal },
  );

  const unfold = options.foldList === false ? () => {} : foldList(list, signal);

  let frame = 0;
  const soon = () => {
    if (frame === 0)
      frame = requestAnimationFrame(() => {
        frame = 0;
        layout();
      });
  };
  reflect();
  layout();
  addEventListener('resize', soon, { signal });
  addEventListener('load', soon, { signal });
  document.fonts?.ready.then(() => {
    if (!signal.aborted) soon();
  });
  const watcher = new ResizeObserver(soon);
  watcher.observe(root);

  return () => {
    if (popFor) pop.hidePopover();
    controller.abort();
    watcher.disconnect();
    cancelAnimationFrame(frame);
    unfold();
    margin.remove();
    pop.remove();
    for (const { sup, link } of notes.flatMap((note) => note.markers)) {
      sup.classList.remove('cw-fn-sup');
      link.classList.remove('cw-fn-mark', 'cw-fn-mark-on');
      link.removeAttribute('aria-expanded');
    }
    root.classList.remove('cw-fn-page', 'cw-fn-positioned');
  };
}
