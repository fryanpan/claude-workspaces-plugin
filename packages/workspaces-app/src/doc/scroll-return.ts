/**
 * A reader who leaves a doc and comes back is put back on the line they were
 * reading, by reload, by the browser's back, by the in-app back, or by opening
 * the doc again from the board.
 *
 * WHY THE BROWSER CANNOT. The doc scrolls in `#editor`, not in the document,
 * and its text arrives after the page has loaded (the Yjs sync, or the cached
 * copy). Measured in headless Chromium at 1180x820 and 430x932 on a doc with
 * sixteen `{width=220}` images and four `::html` frames: a reader parked at
 * block 23 (scrollTop 5621) came back to the doc's title at scrollTop 0 on
 * every path — reload, back from the board, and the router's back. Nothing in
 * the app wrote the position down. A browser that does restore a raw offset
 * (Safari keeps one per history entry) applies it before the images above the
 * reader have any height, so the same number names a different block once
 * they load — the "somewhere else" a reader sees.
 *
 * SO THE SPOT IS A BLOCK, NOT A PIXEL. What is saved is the first block that
 * begins on screen — its `cwId` where it has one, its index and its first
 * words otherwise — and how far below the pane's top edge it sat. Restoring
 * puts that block back on that pixel, and keeps it there while the content
 * above it grows (an image's bytes, a frame posting its height): a
 * `ResizeObserver` on the prose fires after layout and before paint, so each
 * correction lands in the frame that grew. The pin lets go the moment the
 * reader acts — a wheel, a touch, a click, a key — or after `PIN_MS`.
 *
 * Not restored when the address names a place of its own: `?thread=` opens
 * a comment, and a followed person's spot (`doc-spot-slot.ts`) wins too.
 */
import type { Node as ProseNode } from '@tiptap/pm/model';
import type { EditorView } from '@tiptap/pm/view';
import type { MountScope } from '../mount-scope.ts';

/** Where the reader was on one doc. */
export interface ReturnSpot {
  /** The block's `cwId`, or null for a block that has none. */
  id: string | null;
  /** Its index among the doc's top-level blocks. */
  index: number;
  /** Its first words, so an index that moved is not trusted blindly. */
  text: string;
  /** Its top, in CSS pixels below the pane's top edge. */
  offset: number;
  savedAt: number;
}

const STORE_KEY = 'cw-doc-return';
/** Docs remembered per browser; the oldest go first. */
export const MAX_DOCS = 100;
const TEXT_CHARS = 80;
/** How long a restore waits for the block to exist at all. */
const FIND_MS = 10_000;
/** How long a restored spot is held against late content, at most. */
export const PIN_MS = 20_000;
/** Scroll settles this long before the spot is written down. */
const SAVE_DEBOUNCE_MS = 150;

type Spots = Record<string, ReturnSpot>;

function isSpot(v: unknown): v is ReturnSpot {
  if (!v || typeof v !== 'object') return false;
  const s = v as Record<string, unknown>;
  return (
    (s.id === null || typeof s.id === 'string') &&
    typeof s.index === 'number' &&
    Number.isInteger(s.index) &&
    s.index >= 0 &&
    typeof s.text === 'string' &&
    typeof s.offset === 'number' &&
    Number.isFinite(s.offset) &&
    typeof s.savedAt === 'number'
  );
}

/** Every remembered spot. A store that is missing, unreadable or not ours
 *  reads as empty, and a malformed entry is dropped. */
export function readSpots(storage: Pick<Storage, 'getItem'>): Spots {
  let raw: string | null = null;
  try {
    raw = storage.getItem(STORE_KEY);
  } catch {
    return {};
  }
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out: Spots = {};
  for (const [docId, spot] of Object.entries(parsed as Record<string, unknown>)) {
    if (isSpot(spot)) out[docId] = spot;
  }
  return out;
}

export function loadSpot(storage: Pick<Storage, 'getItem'>, docId: string): ReturnSpot | null {
  return readSpots(storage)[docId] ?? null;
}

/** Remember `spot` for `docId`, keeping the `MAX_DOCS` most recent. */
export function saveSpot(
  storage: Pick<Storage, 'getItem' | 'setItem'>,
  docId: string,
  spot: ReturnSpot,
): void {
  const spots = readSpots(storage);
  spots[docId] = spot;
  const kept = Object.entries(spots)
    .sort((a, b) => b[1].savedAt - a[1].savedAt)
    .slice(0, MAX_DOCS);
  try {
    storage.setItem(STORE_KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    // Full or refused: the reader is not put back, which is today's behaviour.
  }
}

/** A top-level block, as the finder sees it. */
export interface BlockInfo {
  id: string | null;
  text: string;
}

/** Which of `blocks` is the one `spot` names, or -1. By id where the spot has
 *  one; else by index when that block still starts with the same words; else
 *  the first block with those words; else nothing. */
export function findSpotIndex(blocks: readonly BlockInfo[], spot: ReturnSpot): number {
  if (spot.id) {
    const i = blocks.findIndex((b) => b.id === spot.id);
    if (i >= 0) return i;
  }
  const at = blocks[spot.index];
  if (at && at.text === spot.text) return spot.index;
  if (spot.text) {
    const i = blocks.findIndex((b) => b.text === spot.text);
    if (i >= 0) return i;
  }
  return -1;
}

function blockInfo(node: ProseNode): BlockInfo {
  const id = node.attrs.cwId;
  return {
    id: typeof id === 'string' && id ? id : null,
    text: node.textContent.trim().slice(0, TEXT_CHARS),
  };
}

/** The doc's top-level blocks with the element each is drawn in. */
function topBlocks(view: EditorView): Array<{ info: BlockInfo; el: HTMLElement | null }> {
  const out: Array<{ info: BlockInfo; el: HTMLElement | null }> = [];
  view.state.doc.forEach((node, offset) => {
    const dom = view.nodeDOM(offset);
    out.push({ info: blockInfo(node), el: dom instanceof HTMLElement ? dom : null });
  });
  return out;
}

/** The reader's spot now: the first block that begins on screen, or the one
 *  running past the top when none does. Null with nothing laid out. */
export function readSpot(view: EditorView, scroller: HTMLElement): ReturnSpot | null {
  const top = scroller.getBoundingClientRect().top;
  let straddler: ReturnSpot | null = null;
  const blocks = topBlocks(view);
  for (let index = 0; index < blocks.length; index++) {
    const b = blocks[index] as (typeof blocks)[number];
    if (!b.el) continue;
    const r = b.el.getBoundingClientRect();
    if (r.height <= 0 || r.bottom <= top + 1) continue;
    const spot = { ...b.info, index, offset: r.top - top, savedAt: Date.now() };
    if (r.top >= top - 1) return spot;
    straddler ??= spot;
  }
  return straddler;
}

/** Put `spot`'s block back on its pixel. False when it is not in the doc. */
function place(view: EditorView, scroller: HTMLElement, spot: ReturnSpot): boolean {
  const blocks = topBlocks(view);
  const i = findSpotIndex(
    blocks.map((b) => b.info),
    spot,
  );
  const el = i >= 0 ? blocks[i]?.el : null;
  if (!el) return false;
  const dy = el.getBoundingClientRect().top - scroller.getBoundingClientRect().top - spot.offset;
  if (Math.abs(dy) >= 0.5) scroller.scrollTop += dy;
  return true;
}

/** Inputs that mean the reader has taken over the scroll. */
const READER_INPUTS = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;

export function wireScrollReturn(opts: {
  docId: string;
  view: () => EditorView | null;
  scroller: HTMLElement;
  scope: MountScope;
  /** Whether the address or a follow already names where to land. */
  hasOwnTarget: () => boolean;
  storage?: Storage;
}): void {
  const { docId, scroller, scope } = opts;
  const storage = opts.storage ?? globalThis.localStorage;
  if (!storage) return;
  // The page owns where a doc opens; a browser-restored offset is a pixel
  // from another layout.
  try {
    if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
  } catch {}

  const spot = opts.hasOwnTarget() ? null : loadSpot(storage, docId);
  /** Restoring (or waiting to): the reader's spot is not written down yet,
   *  or a half-loaded doc would overwrite where they really were. */
  let restoring = spot !== null;
  let pinned = false;
  const timers: Array<ReturnType<typeof setTimeout>> = [];

  /** `leaving` is the unmount's own save: the scope reads as disposed by
   *  then, and the blocks are still drawn. */
  const save = (leaving = false): void => {
    if (restoring || (scope.disposed && !leaving)) return;
    const v = opts.view();
    if (!v) return;
    const now = readSpot(v, scroller);
    if (now) saveSpot(storage, docId, now);
  };
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  const saveSoon = (): void => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      save();
    }, SAVE_DEBOUNCE_MS);
  };
  scope.listen(scroller, 'scroll', saveSoon, { passive: true });
  scope.listen(window, 'pagehide', () => save());
  scope.listen(document, 'visibilitychange', () => {
    if (document.visibilityState === 'hidden') save();
  });
  // Registered after the editor, so it runs before the editor is torn down:
  // an in-app navigation reads the spot while the blocks are still drawn.
  scope.onCleanup(() => {
    if (saveTimer) clearTimeout(saveTimer);
    for (const t of timers) clearTimeout(t);
    save(true);
  });

  if (!spot) return;

  let resize: ResizeObserver | null = null;
  let mutate: MutationObserver | null = null;
  const disconnect = (): void => {
    resize?.disconnect();
    mutate?.disconnect();
    for (const type of READER_INPUTS) window.removeEventListener(type, release, true);
  };
  const release = (): void => {
    if (!restoring && !pinned) return;
    restoring = false;
    pinned = false;
    disconnect();
  };
  // Teardown only disconnects: it runs before the save above, and a doc left
  // while still restoring must not write its half-loaded spot.
  scope.onCleanup(disconnect);
  for (const type of READER_INPUTS) {
    window.addEventListener(type, release, { capture: true, passive: true });
  }

  const hold = (): void => {
    if (scope.disposed || (!restoring && !pinned)) return;
    const v = opts.view();
    if (!v) return;
    if (place(v, scroller, spot)) {
      if (restoring) {
        restoring = false;
        pinned = true;
        resize?.observe(v.dom);
        timers.push(setTimeout(release, PIN_MS));
      }
    }
  };
  // Content arriving (the sync, a remote edit, a frame inserted after the
  // board's embeds load) is a mutation; content growing in place (an image's
  // bytes, a frame's posted height) is a resize. Either moves the block.
  resize = new ResizeObserver(hold);
  mutate = new MutationObserver(hold);
  mutate.observe(scroller, { childList: true, subtree: true });
  timers.push(
    setTimeout(() => {
      if (restoring) release();
    }, FIND_MS),
  );
  hold();
}
