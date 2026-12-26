/**
 * The doc page's notice that the doc's file changed during an edit and the
 * doc kept the edit. The same bar as "New version available"
 * (`stale-client.ts`): fixed over the page, so the text being typed does not
 * move, clear of the caret's line and of a component's open formatting menu,
 * and up until it is dismissed.
 *
 * It says "an edit", not "your edit": every open page is told, and the edit
 * may be another person's or an agent's.
 */
import type { FeedbackClient } from '@claude-workspaces/core';
import type { FileConflict } from '@claude-workspaces/core/mdx-component-runtime';
import { onFileConflict, trackFileConflicts } from '../file-conflict.ts';

const KEPT = 'This doc’s file changed during an edit, and the doc kept the edit.';
const WITH_BACKUP =
  'The file’s version is saved as a backup; ask the board’s agent to bring it back.';
const NO_BACKUP =
  'The file’s version could not be saved as a backup; look for it in git or where it was written.';

/** The space kept between the notice and the words above or below it, in px. */
const GAP = 8;

/** The line the caret is on, or null when nothing has the caret. */
function caretLine(): DOMRect | null {
  const field = document.activeElement;
  if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement)
    return field.getBoundingClientRect();
  const picked = document.getSelection();
  const at = picked?.focusNode;
  if (!at) return null;
  const caret = document.createRange();
  caret.setStart(at, picked.focusOffset);
  // An empty line has no caret box of its own.
  const line = at instanceof Element ? at : at.parentElement;
  return caret.getClientRects()[0] ?? line?.getBoundingClientRect() ?? null;
}

/** How much the bar is in the way: over the caret's line counts most, then
 *  over the formatting menu of an editor inside a component. */
function inTheWay(bar: HTMLElement): number {
  const box = bar.getBoundingClientRect();
  const under = (r: DOMRect) => r.bottom > box.top - GAP && r.top < box.bottom + GAP;
  const line = caretLine();
  const menus = [...document.querySelectorAll('.cw-rich-bar:not([hidden])')]
    .map((el) => el.getBoundingClientRect())
    .filter((r) => r.width > 0 && r.left < box.right && r.right > box.left);
  return (line && under(line) ? 2 : 0) + (menus.some(under) ? 1 : 0);
}

/** Move the bar to the other end of the page when it is in the way here and
 *  less so there. */
function clearOfTyping(bar: HTMLElement): void {
  const here = inTheWay(bar);
  if (!here) return;
  const put = (top: string) => {
    bar.style.top = top;
    bar.style.bottom = top && 'auto';
  };
  const was = bar.style.top;
  // A phone's keyboard can push the top of the page out of view.
  const seen = window.visualViewport?.offsetTop ?? 0;
  const text = document.getElementById('editor')?.getBoundingClientRect().top ?? 0;
  put(was ? '' : `${Math.max(seen, text) + GAP}px`);
  if (inTheWay(bar) >= here) put(was);
}

function show({ backup }: FileConflict): HTMLElement {
  const bar = document.createElement('div');
  bar.className = 'stale-client file-conflict';
  bar.setAttribute('role', 'status');
  const text = document.createElement('span');
  text.className = 'stale-client__text';
  text.textContent = `${KEPT} ${backup ? WITH_BACKUP : NO_BACKUP}`;
  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.className = 'stale-client__dismiss';
  dismiss.setAttribute('aria-label', 'Dismiss');
  dismiss.textContent = '✕';
  // The press keeps the focus, and a phone's keyboard, in the text.
  dismiss.addEventListener('mousedown', (e) => e.preventDefault());
  dismiss.addEventListener('click', () => bar.remove());
  bar.append(text, dismiss);
  document.body.append(bar);
  clearOfTyping(bar);
  return bar;
}

/** Show the notice at each conflict on the file of `client`'s doc, one at a
 *  time, until the page leaves the doc. */
export function mountFileConflictNotice(client: FeedbackClient): void {
  let bar: HTMLElement | null = null;
  const follow = () => {
    if (bar?.isConnected) clearOfTyping(bar);
  };
  document.addEventListener('selectionchange', follow);
  trackFileConflicts(client);
  onFileConflict(client.ydoc, (conflict) => {
    bar?.remove();
    bar = show(conflict);
  });
  client.ydoc.once('destroy', () => {
    document.removeEventListener('selectionchange', follow);
    bar?.remove();
  });
}
