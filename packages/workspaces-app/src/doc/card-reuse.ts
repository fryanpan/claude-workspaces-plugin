/**
 * Keep the comment cards whose own content did not change when a list of them
 * is redrawn.
 *
 * The thread drawer and the balloon margin used to rebuild every card when any
 * one thread changed. Each card holds a reply box, and each reply box mounts
 * its own editor, so one agent's reply on a doc with 40 threads mounted 80
 * editors (40 in the drawer, 40 in the margin). Each mount then asked the page
 * to measure every card again. With three agents replying, measured on
 * staging, that was 172 editor mounts a second and the doc page's main thread
 * was busy for 14 of every 20 seconds, so typed letters waited up to 1.6s to
 * appear. A card whose key is the same as before draws the same thing, so it
 * is kept, editor and all.
 *
 * The order matters for one more reason: a kept card is never taken out of the
 * page while the new ones are built. `md-composer.ts` destroys the editor of
 * any reply box that has left the page when the next box is attached, so a
 * kept card that was detached during the rebuild would come back with a dead
 * editor.
 */

/** The children of `parent` that `stamps` recorded a key for, by key. */
export function keyedChildren(
  parent: Element,
  stamps: WeakMap<Element, string>,
): Map<string, HTMLElement> {
  const prior = new Map<string, HTMLElement>();
  for (const el of Array.from(parent.children)) {
    const key = stamps.get(el);
    if (key !== undefined) prior.set(key, el as HTMLElement);
  }
  return prior;
}

/** The cards a list will show, in order: kept ones from `prior` where the key
 *  is unchanged, new ones from `build` for the rest. With `stamps`, each card's
 *  key is recorded there for the next call's `keyedChildren`. */
export function reuseCards<T>(
  items: readonly T[],
  keyOf: (item: T) => string,
  prior: ReadonlyMap<string, HTMLElement>,
  build: (item: T) => HTMLElement,
  stamps?: WeakMap<Element, string>,
): { els: HTMLElement[]; keys: string[]; kept: Set<HTMLElement> } {
  const kept = new Set<HTMLElement>();
  const keys = items.map(keyOf);
  const els = items.map((item, i) => {
    const old = prior.get(keys[i] ?? '');
    if (old && !kept.has(old)) {
      kept.add(old);
      return old;
    }
    return build(item);
  });
  els.forEach((el, i) => stamps?.set(el, keys[i] ?? ''));
  return { els, keys, kept };
}

/**
 * Put `next` into `parent` in order, without moving a kept element that is
 * already in the right order. A focused reply box that is moved loses focus,
 * and on an iPad that closes the keyboard. When the kept elements are out of
 * order, everything is appended again in order, which is what the full
 * rebuild did; the callers restore focus after it.
 */
export function placeInOrder(
  parent: Element,
  next: readonly Element[],
  kept: ReadonlySet<Element>,
): void {
  const stay = next.filter((el) => kept.has(el) && el.parentNode === parent);
  const inOrder = stay.every(
    (el, i) =>
      i === 0 ||
      ((stay[i - 1] as Element).compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) !==
        0,
  );
  if (!inOrder) {
    for (const el of next) parent.appendChild(el);
    return;
  }
  const staying = new Set(stay);
  let before: Element | null = null;
  for (let i = next.length - 1; i >= 0; i--) {
    const el = next[i] as Element;
    if (!staying.has(el)) parent.insertBefore(el, before);
    before = el;
  }
}
