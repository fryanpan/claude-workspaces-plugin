/**
 * What `footnotes.ts` reads off a plain page: which markers name which notes,
 * and a copy of a note's own elements.
 *
 * A copy is made with `cloneNode`, never from a string, so a note's words can
 * only ever be the words already on the page.
 */

/** One marker in the text. */
export interface Marker {
  sup: HTMLElement;
  link: HTMLAnchorElement;
}

/** One note in the list, with every marker that names it. */
export interface PageNote {
  /** What its marker reads: the note's number. */
  n: string;
  item: HTMLElement;
  markers: Marker[];
}

/** The fragment a same-page link names, decoded, or null. */
function fragmentOf(link: HTMLAnchorElement): string | null {
  const href = link.getAttribute('href') ?? '';
  if (!href.startsWith('#') || href.length < 2) return null;
  try {
    return decodeURIComponent(href.slice(1));
  } catch {
    return href.slice(1);
  }
}

/** The notes of `list` that a marker under `within` names, in the order the
 *  text first names them. */
export function notesOf(list: HTMLElement, within: ParentNode): PageNote[] {
  const items = new Map<string, HTMLElement>();
  for (const child of list.children) {
    if (child.id) items.set(child.id, child as HTMLElement);
  }
  const notes = new Map<string, PageNote>();
  for (const link of within.querySelectorAll<HTMLAnchorElement>('sup.fn > a[href^="#"]')) {
    const id = fragmentOf(link);
    const item = id === null ? undefined : items.get(id);
    const sup = link.parentElement;
    if (id === null || !item || !sup) continue;
    const held = notes.get(id);
    if (held) held.markers.push({ sup, link });
    else {
      // `[1]` in the text is note 1 in the margin.
      const n = (link.textContent ?? '').replace(/[[\]\s]/g, '');
      notes.set(id, { n, item, markers: [{ sup, link }] });
    }
  }
  return [...notes.values()];
}

/** The element the notes sit beside: the article the markers are in, or the
 *  nearest ancestor that holds every one of them. */
export function textRoot(list: HTMLElement, notes: PageNote[]): HTMLElement {
  const markers = notes.flatMap((note) => note.markers);
  const first = markers[0]?.sup;
  let root: HTMLElement =
    first?.closest('article') ?? first?.closest('main') ?? list.parentElement ?? document.body;
  while (root.parentElement && markers.some((m) => !root.contains(m.sup))) {
    root = root.parentElement;
  }
  return root;
}

/** A note's own elements, copied, without its link back to the text. */
export function noteContent(note: PageNote): DocumentFragment {
  const copy = note.item.cloneNode(true) as HTMLElement;
  const ids = new Set(note.markers.flatMap((m) => [m.link.id, m.sup.id]).filter(Boolean));
  for (const link of copy.querySelectorAll('a')) {
    const target = fragmentOf(link);
    const back =
      (target !== null && (ids.has(target) || target.startsWith('fnref'))) ||
      link.matches('[role="doc-backlink"], [aria-label="Back to text"]');
    if (back) {
      link.remove();
      continue;
    }
    link.classList.add('cw-fn-link');
    // Following a source keeps the reader's place in the text.
    if (link.hasAttribute('href') && target === null && !link.target) {
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
    }
  }
  for (const code of copy.querySelectorAll('code')) code.classList.add('cw-fn-code');
  for (const el of copy.querySelectorAll('[id]')) el.removeAttribute('id');
  const out = document.createDocumentFragment();
  out.append(...copy.childNodes);
  if (out.firstChild instanceof Text) out.firstChild.data = out.firstChild.data.trimStart();
  return out;
}
