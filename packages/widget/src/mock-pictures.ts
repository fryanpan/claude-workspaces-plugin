/**
 * Puts a large mock's pictures back as they arrive.
 *
 * The server sends them after the mock's markup and the comment controls, one
 * small script each (`server/src/mockup-pictures.ts`), and leaves a stand-in
 * of the same size in each one's place. This runs before the first of them.
 *
 * The server does this only for a mock whose own scripts cannot tell
 * (`SEES` there). Such a script may still have taken an element off the page
 * and put it back later, a tab's content for one, so what is added to the page
 * is looked at for as long as it is open.
 */
import { PICTURE_ARRIVED, stubbedPicture } from '@claude-workspaces/core/mock-picture-stub';

export interface LatePictures {
  /** Calls `done` once every picture on the first screen has been put back:
   *  at once when none is missing, and at the latest when the page is parsed. */
  onFirstScreen(done: () => void): void;
  /** Whether any picture is still to come. */
  late: boolean;
}

/** Call from a script of the page that comes after the mock's markup. */
export function fillPictures(window: Window & typeof globalThis): LatePictures {
  const { document } = window;
  const here = new Map<number, string>();
  const waiting = new Map<number, Set<HTMLImageElement>>();
  const look = (img: HTMLImageElement): void => {
    const n = stubbedPicture(img.getAttribute('src'));
    if (n === null) return;
    const src = here.get(n);
    if (src !== undefined) img.setAttribute('src', src);
    else waiting.set(n, (waiting.get(n) ?? new Set()).add(img));
  };
  const lookIn = (root: ParentNode): void => {
    for (const img of root.querySelectorAll('img')) look(img);
  };
  lookIn(document);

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
      for (const el of els) if (onScreen(el, window)) missing.add(n);
    }
    if (missing.size === 0) tell();
  };
  const unsized = new Set(
    [...waiting.values()]
      .flatMap((els) => [...els])
      .filter((el) => !el.complete && el.loading !== 'lazy'),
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
  /** From the first picture on: one put back on the page since the look above,
   *  and any put back later. */
  const watch = (): void => {
    lookIn(document);
    new window.MutationObserver((records) => {
      for (const node of records.flatMap((r) => [...r.addedNodes])) {
        if (node instanceof window.HTMLImageElement) look(node);
        else if (node instanceof window.Element) lookIn(node);
      }
    }).observe(document, { childList: true, subtree: true });
  };
  const page = window as unknown as Record<string, unknown>;
  page[PICTURE_ARRIVED] = (n: number, src: string): void => {
    document.currentScript?.remove();
    if (here.size === 0) watch();
    here.set(n, src);
    const els = waiting.get(n) ?? [];
    waiting.delete(n);
    for (const img of els) look(img);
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

function onScreen(el: HTMLImageElement, window: Window): boolean {
  const r = el.getBoundingClientRect();
  if (r.top >= window.innerHeight || r.left >= window.innerWidth) return false;
  // A lazy one may have no size until it is asked for, so its place counts.
  if (el.loading === 'lazy' && !el.complete && r.height === 0) return r.bottom >= 0;
  return r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0;
}
