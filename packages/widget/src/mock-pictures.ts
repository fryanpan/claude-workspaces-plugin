/**
 * Puts a large mock's pictures back as they arrive.
 *
 * The server sends them after the mock's markup and the comment controls, one
 * small script each (`server/src/mockup-pictures.ts`), and leaves a stand-in
 * of the same size in each one's place. This runs before the first of them.
 *
 * A mock's own script may copy a stand-in before its picture arrives: a card
 * cloned for each row, a list redrawn from the HTML it read at start. So every
 * picture added to the page is looked at too, for as long as the page is open,
 * and one that names a picture already here is filled. A mock that changed an
 * element's picture in the meantime keeps its own.
 */
import { PICTURE_ARRIVED, stubbedPicture } from '@claude-workspaces/core/mock-picture-stub';

const ADDRESSES = ['src', 'href', 'xlink:href'];
const PICTURES = 'img,image';

export interface LatePictures {
  /** Calls `done` once every picture on the first screen has been put back:
   *  at once when none is missing, and at the latest when the page is parsed. */
  onFirstScreen(done: () => void): void;
  /** Whether any picture is still to come. */
  late: boolean;
}

/** The attribute of `el` that holds a stand-in, and whose. */
function stubOn(el: Element): { attr: string; n: number } | null {
  for (const attr of ADDRESSES) {
    const n = stubbedPicture(el.getAttribute(attr));
    if (n !== null) return { attr, n };
  }
  return null;
}

/** Call from a script of the page that comes after the mock's markup. */
export function fillPictures(window: Window & typeof globalThis): LatePictures {
  const { document } = window;
  const here = new Map<number, string>();
  const waiting = new Map<number, Set<Element>>();
  const look = (el: Element): void => {
    const stub = stubOn(el);
    if (!stub) return;
    const src = here.get(stub.n);
    if (src !== undefined) {
      el.setAttribute(stub.attr, src);
      return;
    }
    const same = waiting.get(stub.n) ?? new Set();
    waiting.set(stub.n, same.add(el));
  };
  const lookAll = (): void => {
    for (const el of document.querySelectorAll(PICTURES)) look(el);
  };
  lookAll();

  /** The first screen's missing pictures, or null until every stand-in has its
   *  size: before that, one the mock gives no size stands at nothing. */
  let missing: Set<number> | null = null;
  const told: Array<() => void> = [];
  const tell = (): void => {
    missing = new Set();
    for (const done of told.splice(0)) done();
  };
  const measure = (): void => {
    if (missing) return;
    missing = new Set();
    for (const [n, els] of waiting) {
      for (const el of els) if (onScreen(el.getBoundingClientRect(), window)) missing.add(n);
    }
    if (missing.size === 0) tell();
  };
  const unsized = new Set(
    [...waiting.values()]
      .flatMap((els) => [...els])
      .filter(
        (el) => el instanceof window.HTMLImageElement && !el.complete && el.loading !== 'lazy',
      ),
  );
  for (const el of unsized) {
    const sized = (): void => {
      if (unsized.delete(el) && unsized.size === 0) measure();
    };
    el.addEventListener('load', sized, { once: true });
    el.addEventListener('error', sized, { once: true });
  }
  const late = waiting.size > 0;
  if (unsized.size === 0) measure();
  const watch = (): void => {
    // Anything the page added since the look above, then whatever it adds.
    lookAll();
    new window.MutationObserver((records) => {
      for (const r of records) {
        if (r.type === 'attributes') look(r.target as Element);
        for (const node of r.addedNodes) {
          if (!(node instanceof window.Element)) continue;
          look(node);
          for (const el of node.querySelectorAll(PICTURES)) look(el);
        }
      }
    }).observe(document, { childList: true, subtree: true, attributeFilter: ['src', 'href'] });
  };
  const page = window as unknown as Record<string, unknown>;
  page[PICTURE_ARRIVED] = (n: number, src: string): void => {
    document.currentScript?.remove();
    if (here.size === 0) watch();
    here.set(n, src);
    const els = waiting.get(n) ?? [];
    waiting.delete(n);
    for (const el of els) look(el);
    if (missing?.delete(n) && missing.size === 0) tell();
  };
  // Every picture's script has run by then.
  const parsed = (): void => {
    delete page[PICTURE_ARRIVED];
    tell();
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', parsed, { once: true });
  } else parsed();
  return {
    onFirstScreen(done) {
      if (missing?.size === 0) done();
      else told.push(done);
    },
    late,
  };
}

function onScreen(r: DOMRect, window: Window): boolean {
  return (
    r.width > 0 &&
    r.height > 0 &&
    r.bottom > 0 &&
    r.right > 0 &&
    r.top < window.innerHeight &&
    r.left < window.innerWidth
  );
}
