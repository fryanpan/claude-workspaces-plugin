/**
 * The doc page's More menu: opening and closing it, for the page's whole
 * life. Every reader of every kind of doc has it, because the way to sign out
 * is in it; "Archive this doc" joins it where the doc allows (doc-archive.ts).
 */
import { SHOW_PARENT } from '../account/account-element.ts';

function setMenu(doc: Document, open: boolean): void {
  const more = doc.getElementById('doc-more');
  const menu = doc.getElementById('more-menu');
  if (!more || !menu) return;
  if (open) {
    const r = more.getBoundingClientRect();
    menu.style.setProperty('--more-right', `${Math.max(8, window.innerWidth - r.right)}px`);
  }
  menu.classList.toggle('hidden', !open);
  menu.setAttribute('aria-hidden', String(!open));
  more.setAttribute('aria-expanded', String(open));
}

export function closeMoreMenu(doc: Document = document): void {
  setMenu(doc, false);
}

/** Returns what undoes it, for a caller that outlives the page's markup. */
export function wireMoreMenu(doc: Document = document): () => void {
  const more = doc.getElementById('doc-more');
  const menu = doc.getElementById('more-menu');
  if (!more || !menu) return () => {};
  const toggle = (e: Event): void => {
    e.stopPropagation();
    setMenu(doc, menu.classList.contains('hidden'));
  };
  const outside = (e: Event): void => {
    // The path, not the target: a click inside can redraw what was clicked.
    if (!e.composedPath().includes(menu)) setMenu(doc, false);
  };
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') setMenu(doc, false);
  };
  const show = (): void => setMenu(doc, true);
  more.addEventListener('click', toggle);
  menu.addEventListener(SHOW_PARENT, show);
  doc.addEventListener('click', outside);
  doc.addEventListener('keydown', onKey);
  return () => {
    more.removeEventListener('click', toggle);
    menu.removeEventListener(SHOW_PARENT, show);
    doc.removeEventListener('click', outside);
    doc.removeEventListener('keydown', onKey);
  };
}
