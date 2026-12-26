/**
 * The page's formatting menu over a rich text editor: a copy of the doc's own
 * bar, so there is one list of buttons, fixed above the editor being typed in
 * and gone when it is not. It covers what is there and moves nothing.
 *
 * A component may name an element for it instead. There it is laid out with the
 * component's own content, and its room is kept while it is hidden.
 */
import type { Editor } from '@tiptap/core';
import { pickDocImages } from '../doc-image-upload.ts';
import { wireFormatBar } from '../doc/editor-toolbar.ts';
import { MountScope } from '../mount-scope.ts';

const GAP = 6;
const EDGE = 8;

const PLACE = 'cw-rich-bars';

/** The one place in `menuIn` for the menus of every editor that names it, so
 *  going from one editor to the next moves nothing either. */
function placeIn(menuIn: HTMLElement): HTMLElement {
  for (const el of menuIn.children) {
    if (el instanceof HTMLElement && el.classList.contains(PLACE)) return el;
  }
  const place = document.createElement('div');
  place.className = PLACE;
  menuIn.appendChild(place);
  return place;
}

/** Add the menu for `editor`, in `menuIn` when there is one, with no quote
 *  button when `quotes` is false. Null on a page with no formatting bar. */
export function richTextBar(
  editor: Editor,
  wrap: HTMLElement,
  imageDocId: string | undefined,
  quotes: boolean,
  menuIn?: HTMLElement,
): { destroy(): void } | null {
  const page = document.getElementById('format-bar');
  if (!page) return null;
  const bar = page.cloneNode(true) as HTMLElement;
  bar.removeAttribute('id');
  bar.classList.remove('is-collapsed');
  bar.classList.add('cw-rich-bar');
  bar.hidden = true;
  // Reading width is the page's own, not this text's.
  const width = bar.querySelector('[data-cmd="width"]');
  if (width?.previousElementSibling?.classList.contains('sep')) {
    width.previousElementSibling.remove();
  }
  width?.remove();
  if (!quotes) bar.querySelector('[data-cmd="blockquote"]')?.remove();
  // A modal dialog hides everything outside it, so the menu goes inside.
  const parent = (menuIn ?? wrap).closest<HTMLElement>('dialog') ?? document.body;
  const room = menuIn ? placeIn(menuIn) : null;
  bar.classList.toggle('is-in-place', room !== null);
  (room ?? parent).appendChild(bar);

  const scope = new MountScope();
  scope.onCleanup(() => {
    bar.remove();
    if (room?.childElementCount === 0) room.remove();
  });
  const closeMenu = wireFormatBar(
    {
      editor,
      ...(imageDocId ? { attachImage: () => pickDocImages(editor, imageDocId) } : {}),
    },
    scope,
    { bar, menuParent: parent },
  );

  const place = () => {
    if (bar.hidden || room) return;
    const box = wrap.getBoundingClientRect();
    const seen = window.visualViewport;
    const pane = wrap.closest('#editor')?.getBoundingClientRect().top ?? 0;
    const top = Math.max(seen?.offsetTop ?? 0, pane) + EDGE;
    const bottom = (seen ? seen.offsetTop + seen.height : window.innerHeight) - EDGE;
    let y = box.top - GAP - bar.offsetHeight;
    if (y < top) y = box.bottom + GAP;
    if (y + bar.offsetHeight > bottom) y = top;
    const right = window.innerWidth - EDGE - bar.offsetWidth;
    bar.style.top = `${y}px`;
    bar.style.left = `${Math.max(EDGE, Math.min(box.left, right))}px`;
  };
  const show = () => {
    bar.hidden = !editor.isEditable;
    place();
  };
  const hide = ({ event }: { event: FocusEvent }) => {
    if (!(event.relatedTarget instanceof Node && bar.contains(event.relatedTarget))) {
      bar.hidden = true;
      closeMenu();
    }
  };
  // A component keeps its clicks from the page, which would close the menu.
  scope.listen(wrap, 'mousedown', closeMenu);
  editor.on('focus', show);
  editor.on('blur', hide);
  editor.on('transaction', place);
  scope.listen(window, 'scroll', place, { capture: true, passive: true });
  scope.listen(window, 'resize', place);
  if (window.visualViewport) {
    scope.listen(window.visualViewport, 'resize', place);
    scope.listen(window.visualViewport, 'scroll', place);
  }
  scope.onCleanup(() => {
    editor.off('focus', show);
    editor.off('blur', hide);
    editor.off('transaction', place);
  });
  return { destroy: () => scope.dispose() };
}
