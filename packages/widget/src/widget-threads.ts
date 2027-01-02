import {
  type Thread,
  cssColor,
  escapeHtml as escape,
  formatTime,
  listThreads,
  pendingDeclaration,
} from '@claude-workspaces/core';
// The anchor LEAVES, never the `anchors` namespace off the core barrel: a
// namespace object keeps every module behind it, and that one carried text-range
// anchors, their validator and the yjs position code they reach — about 1.8 KB
// gzipped that no element pin reads. The build refuses a bundle holding them
// (`scripts/bundle-guard.ts`).
import { contextMatches, samePage } from '@claude-workspaces/core/anchor/context';
import { resolve as resolveElement } from '@claude-workspaces/core/anchor/element';
import { clipAudio, composerNote } from './widget-auth.ts';
import { IGNORE_ATTR, submitOnEnter } from './widget-picker.ts';
import { screenBox } from './widget-screen.ts';
import { receipt, threadSnippet } from './widget-thread-text.ts';
import type { FeedbackWidgetEl } from './widget.ts';

/**
 * Threads, pins and the popover — everything that renders a comment back onto
 * the page.
 *
 * Third and last of B7's extractions. `renderThreadsInto` is the one entry
 * point the element's render loop calls; `positionPins` is the cheap
 * position-only path the scroll, resize and rAF handlers call. The rest is
 * reached from inside this file.
 *
 * The panel's list of threads is not drawn here: it is `widget-page-list.ts`,
 * in `mic.js`, which this render hands every thread it read through
 * `listHook`. It moved out when it learned to sort by page and to take the
 * reader to a thread, which the budgeted bundle had no bytes left to carry.
 */

/** One thread as the render read it, for the page list: whether it has a
 *  spot (`orphan` when it has none on this page) and the element it is on. */
export interface ThreadRow {
  thread: Thread;
  status: 'open' | 'resolved' | 'orphan';
  el: HTMLElement | null;
}

/**
 * The element each anchor last resolved to and its words then, reused while
 * it is still on the page saying the same words: a page that reuses an
 * element for other content gets the anchor resolved afresh. Resolving
 * scores every element of the anchor's tag, and a render resolves every
 * thread: under a hundred threads on a long doc, rendering
 * held the main thread for whole seconds. Keyed on the anchor object the
 * thread's map holds, so an anchor replaced (`replaceAnchor`) is resolved
 * afresh.
 */
const found = new WeakMap<object, [HTMLElement, string | null]>();

export function renderThreadsInto(el: FeedbackWidgetEl): void {
  if (!el.client) return;
  const threads = listThreads(el.client.ydoc);
  // pin layer
  el.threadPositions.clear();
  const pinLayer = el.pinLayer;
  if (!pinLayer) return; // disconnectedCallback fired between schedule and render
  pinLayer.innerHTML = '';
  const annotated: ThreadRow[] = [];
  for (const t of threads) {
    // A subject thread has nothing on the page to pin, but the panel is the
    // one place it can ever appear — dropping it here is how a comment ends
    // up in the store with no surface able to show it.
    if (t.anchor.kind === 'subject') {
      annotated.push({
        thread: t,
        status: t.status === 'resolved' ? 'resolved' : 'open',
        el: null,
      });
      continue;
    }
    if (t.anchor.kind !== 'element' && t.anchor.kind !== 'orphan') continue;
    const statusBase: 'open' | 'resolved' | 'orphan' =
      t.status === 'resolved' ? 'resolved' : 'open';
    // A resolved thread stays resolved whether or not it has a spot: a
    // spot-less one counted as `orphan` was counted open, and listed as new.
    const lost = statusBase === 'resolved' ? statusBase : 'orphan';
    if (t.anchor.kind === 'orphan') {
      annotated.push({ thread: t, status: lost, el: null });
      continue;
    }
    // Pinned when the anchor's captured context matches the current page /
    // view, and dimmed when it was made on this page with other controls set
    // (`samePage`). A tap on either opens the thread and never loads the
    // page; the page list (`widget-page-list.ts`) offers the load back to the
    // state a dimmed one was made in, off the budget.
    // Legacy anchors with no context show everywhere (back-compat). Threads
    // on other pages still reach the panel's list — just not the page.
    const exact = contextMatches(t.anchor.context, el.currentContext);
    if (!exact && !samePage(t.anchor.context, el.currentContext)) {
      annotated.push({ thread: t, status: statusBase, el: null });
      continue;
    }
    const hit = found.get(t.anchor);
    let spot = hit?.[0];
    if (!spot?.isConnected || spot.textContent !== hit?.[1]) {
      const res = resolveElement(t.anchor, { root: document });
      if (!res.ok) {
        // Only a thread made in this very state has lost its spot; one made in
        // another may simply not be drawn in this one.
        annotated.push({ thread: t, status: exact ? lost : statusBase, el: null });
        continue;
      }
      found.set(t.anchor, [(spot = res.element), spot.textContent]);
    }
    annotated.push({ thread: t, status: statusBase, el: spot });
    // A resolved thread is pinned only while the panel shows resolved ones:
    // done work left on the page reads as work still waiting. Its look says
    // which it is (the light styles in `widget.ts`).
    if (statusBase === 'resolved' && !el.showResolved) continue;
    const pin = document.createElement('div');
    pin.setAttribute(IGNORE_ATTR, '');
    pin.className = 'cfw-pin';
    pin.dataset.threadId = t.id;
    pin.dataset.state =
      statusBase === 'resolved' ? statusBase : pendingDeclaration(t) ? 'review' : statusBase;
    pin.title = t.comments[0]?.text ?? 'open thread';
    if (!exact && t.anchor.context?.url) pin.dataset.dim = '';
    pin.addEventListener('click', (ev) => showThreadPopover(el, t, ev.clientX, ev.clientY));
    pinLayer.appendChild(pin);
    el.threadPositions.set(t.id, { el: spot, status: statusBase, at: t.anchor.at });
  }
  positionPins(el);
  el.listHook?.(annotated, (t) => showThreadPopoverForThread(el, t));
}

/** Where a thread's pin goes, kept between frames while its element's size
 *  holds: `spot` is the tip's offset from the element's top-left corner. */
export interface PinPosition {
  el: HTMLElement;
  status: 'open' | 'resolved' | 'orphan';
  at?: { x: number; y: number } | undefined;
  spot?: number[] | undefined;
}

const words = document.createRange();

/**
 * Is a teardrop with its tip at (x, y) clear of the page's text and of the
 * pins already stood this frame?
 *
 * The page is asked what is under nine points of the drop's box, and the text
 * directly inside each element there is measured against the box. A pin used
 * to be drawn over the words of the chip it marked ("Malformed", on a
 * Confirmed chip); nothing about an element's box says where its words are.
 */
function clear(x: number, y: number, placed: number[][], text = true): boolean {
  const l = x - 11;
  const t = y - 26;
  if (l < 0 || x + 11 > innerWidth || t < 0 || y > innerHeight) return false;
  for (const [px, py] of placed) {
    if (Math.abs(px - x) < 22 && Math.abs(py - y) < 27) return false;
  }
  for (let i = 0; text && i < 9; i++) {
    for (const e of document.elementsFromPoint(l + (i % 3) * 11, t + ((i / 3) | 0) * 13.5)) {
      for (const n of e.childNodes) {
        if (n.nodeType !== 3 || !n.textContent?.trim()) continue;
        words.selectNodeContents(n);
        for (const q of words.getClientRects()) {
          if (q.left < x + 11 && q.right > l && q.top < y + 1 && q.bottom > t) return false;
        }
      }
    }
  }
  return true;
}

export function positionPins(el: FeedbackWidgetEl): void {
  if (!el.pinLayer) return;
  const placed: number[][] = [];
  for (const pin of el.pinLayer.children as HTMLCollectionOf<HTMLElement>) {
    const pos = el.threadPositions.get(pin.dataset.threadId ?? '');
    if (!pos) continue;
    const r = pos.el.getBoundingClientRect();
    // An element on a screen the page has not opened has no box, or is not
    // shown. Its pin waits, hidden, and stands on the element when the page
    // shows it — rather than at the no-box corner, off the top left.
    pin.hidden =
      !(r.width || r.height) ||
      pos.el.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false;
    if (pin.hidden) continue;
    // The spot is kept while the element holds its size and its place on the
    // page: a scroll moves neither, but an element that slides has new
    // neighbours under the spot.
    const px = r.left + scrollX;
    const py = r.top + scrollY;
    let s = pos.spot;
    if (!s || s[2] !== r.width || s[3] !== r.height || s[4] !== px || s[5] !== py) {
      // The tapped point first, then the element's edges: past its words
      // (past its right side when they reach it, so a chip's pill is not
      // cut), above it, below it, before its left side.
      // An element with nothing in it has an empty range at the origin; its
      // words end at its right side.
      words.selectNodeContents(pos.el);
      const q = words.getBoundingClientRect();
      const end = q.width ? q.right : r.right;
      const m = r.height / 2 + 13;
      // How far the element reaches as a reader sees it: a heading's box runs
      // the width of the page, but its words stop part way, and a pin by the
      // box's far corner belongs to nothing on screen.
      const w = (r.right - end > 40 ? end : r.right) - r.left;
      const spots = [
        [w + 16, m],
        [w - 12, 0],
        [w - 12, r.height + 27],
        [-12, m],
      ];
      // The tapped point only on an element with words: words are what the
      // check keeps a pin off, and nothing tells it where an icon is drawn —
      // a pin at the tap on an icon button covered the icon.
      // A canvas draws what was tapped — a map's spot — so its tap is the
      // spot too, and pins put on one spot stand around it rather than at
      // the canvas's corner, under the map's own controls.
      const at = pos.at;
      const drawn = pos.el.tagName === 'CANVAS';
      if (
        (drawn || pos.el.textContent?.trim()) &&
        at &&
        at.x >= 0 &&
        at.x <= 1 &&
        at.y >= 0 &&
        at.y <= 1
      ) {
        const [x, y] = [at.x * r.width, at.y * r.height];
        spots.unshift(
          [x, y],
          ...(drawn
            ? [
                [x + 24, y],
                [x - 24, y],
                [x, y - 28],
                [x, y + 28],
              ]
            : []),
        );
      }
      let c = spots.find(([x, y]) => clear(r.left + x, r.top + y, placed));
      // More threads on it than spots: a row along its top, then rows under
      // it, clear of the other pins — of the page's words too, the first time
      // round those four rows.
      const n = Math.max(1, (w / 24) | 0);
      for (let k = 0; !c && k < 8 * n; k++) {
        const j = ((k % (4 * n)) / n) | 0;
        const d = [w - 12 - 24 * (k % n), j && r.height - 2 + 29 * j];
        if (clear(r.left + d[0], r.top + d[1], placed, k < 4 * n)) c = d;
      }
      c ??= spots[0];
      s = [c[0], c[1], r.width, r.height, px, py];
      // Kept only when the drop was on screen: off it, the page has nothing
      // under the points to say whether they were clear.
      if (r.top + s[1] > 26 && r.top + s[1] < innerHeight) pos.spot = s;
    }
    const x = r.left + s[0];
    const y = r.top + s[1];
    placed.push([x, y]);
    pin.style.left = `${x}px`;
    pin.style.top = `${y}px`;
  }
}

function showThreadPopoverForThread(el: FeedbackWidgetEl, t: Thread): void {
  // Beside its pin, where it has one: a pin on a canvas stands at the spot
  // tapped, and the canvas's corner can be the width of the page away.
  const pos = el.threadPositions.get(t.id);
  const s = pos?.spot;
  if (pos && s) {
    const r = pos.el.getBoundingClientRect();
    showThreadPopover(el, t, r.left + (s[0] ?? 0), r.top + (s[1] ?? 0));
    return;
  }
  if (t.anchor.kind === 'element') {
    const res = resolveElement(t.anchor, { root: document });
    if (res.ok) {
      const r = res.element.getBoundingClientRect();
      showThreadPopover(el, t, r.right, r.top);
      return;
    }
  }
  showThreadPopover(el, t, innerWidth / 2, 80);
}

/**
 * The open popover below its spot, held above the bottom of the SCREEN: a
 * phone's keyboard opens once the reply box takes focus, after the popover
 * was placed, and the window's height knows nothing of it. Run again by
 * `widget.ts` whenever the screen changes.
 */
export function placePopover(el: FeedbackWidgetEl): void {
  const pop = el.shadow.querySelector<HTMLElement>('.thread-popover[data-y]');
  const s = screenBox();
  if (pop) {
    const bot = s ? s.offsetTop + s.height : innerHeight;
    pop.style.top = `${Math.min(Number(pop.dataset.y), bot - pop.offsetHeight - 8)}px`;
  }
}

export function showThreadPopover(el: FeedbackWidgetEl, t: Thread, cx: number, cy: number): void {
  el.shadow.querySelector('.thread-popover')?.remove();
  const pop = document.createElement('div');
  pop.className = 'thread-popover';
  // The screen's right edge: `innerWidth` is the page's, past it when the
  // page is wider than a phone.
  const vv = screenBox();
  pop.style.left = `${Math.min(cx + 6, (vv ? vv.offsetLeft + vv.width : innerWidth) - 340)}px`;
  const snippet = threadSnippet(t.anchor);
  const status = t.anchor.kind === 'orphan' ? 'orphan' : t.status;
  pop.innerHTML =
    '<header>' +
    `<span class="tag tag-${status}">${status}</span>` +
    '<button class="icon-btn close">×</button>' +
    '</header>' +
    `<div class="snippet">${escape(snippet)}</div>` +
    '<div class="comments"></div>' +
    '<div class="actions">' +
    `<textarea rows="2" placeholder="Reply as ${escape(el.user?.name ?? 'Anon')}…"></textarea>` +
    '<button class="primary submit">Reply</button>' +
    (status === 'resolved'
      ? '<button class="reopen">Reopen</button>'
      : status === 'open'
        ? '<button class="resolve">Resolve</button>'
        : '') +
    '</div>';
  const cList = pop.querySelector('.comments') as HTMLElement;
  for (const c of t.comments) {
    const row = document.createElement('div');
    row.className = 'comment';
    row.innerHTML =
      `<div class="author"><span class="swatch" style="background:${cssColor(c.author.color)}"></span>${escape(c.author.name)} <span class="time">${formatTime(c.ts)}</span>${receipt(c, t, el)}</div>` +
      `<div class="body">${escape(c.text)}</div>` +
      // A spoken comment keeps its clip and the words as heard.
      (c.voice
        ? `<div class="vnote"><button data-clip="${escape(c.voice.clip)}">▶ Play</button><details><summary>Raw words</summary>${escape(c.voice.raw)}</details></div>`
        : '');
    cList.appendChild(row);
  }
  el.shadow.appendChild(pop);
  // Below the spot, unless that runs it past the bottom: then it ends 8px
  // above the bottom edge, with its reply box and Reply button on screen. The
  // comment list scrolls a thread's element to the middle, and one on a
  // page's last lines stays near the bottom. Measured once, in the microtask
  // after the page's own observers have added an ask or a suggestion to it
  // (`widget-ask.ts`, `edit/edit-suggest.ts`): theirs was queued by the
  // append above, so it runs first. Nothing else sees the popover before it
  // has its place. It moves after only when the screen does (`placePopover`).
  pop.dataset.y = String(cy + 6);
  queueMicrotask(() => placePopover(el));
  pop.querySelector('.close')?.addEventListener('click', () => pop.remove());
  cList.addEventListener('click', (ev) => {
    const clip = (ev.target as Element).closest('[data-clip]')?.getAttribute('data-clip');
    if (clip) {
      void clipAudio(el, clip)
        .then((a) => a?.play())
        .catch(() => {});
    }
  });
  const ta = pop.querySelector('textarea') as HTMLTextAreaElement;
  // The words last sent and not known to be stored. Once they are, a retry
  // still on its way must not reopen this.
  let said = '';
  const send = async (): Promise<void> => {
    const text = ta.value.trim();
    if (!text) return;
    // Emptied as it goes. The reply can reach the page by its socket before
    // the POST answers, and on a mock that redraws the comment view, which
    // carries the box's words into a new popover; the one closed below is
    // then the old one. A refusal puts the words back.
    said = text;
    ta.value = '';
    // The box holds still, as the composer's does: after no answer too, so
    // replying again is the same reply and one that lands late can close this.
    ta.readOnly = true;
    // A rejected fetch (server unreachable) is a reply not sent like any
    // other. The note stands until the reply goes.
    const posted = await el
      .postReply(t.id, text, () => {
        // A refusal unlocked the words: others may be in the box, or sent.
        if (!ta.readOnly || said !== text) return;
        said = '';
        // Nothing once the comment view has redrawn it: see above.
        return pop.parentNode?.removeChild(pop);
      })
      .catch(() => null);
    if (posted || said !== text) return pop.remove();
    ta.value = text;
    ta.readOnly = posted === null;
    // Closed or redrawn while it was on its way: the words come back with it.
    if (!pop.isConnected) el.shadow.appendChild(pop);
    const note = composerNote(pop, 'Not sent — send again.');
    // Whatever they type next is not what failed, so the note goes with it.
    ta.oninput = () => note.remove();
  };
  pop.querySelector('.submit')?.addEventListener('click', send);
  // The rule the new-comment box keeps: Enter sends, Shift+Enter is a line.
  submitOnEnter(ta, send);
  pop.querySelector('.resolve,.reopen')?.addEventListener('click', async () => {
    await el.setStatus(t.id, status === 'open' ? 'resolved' : 'open');
    pop.remove();
  });
}
