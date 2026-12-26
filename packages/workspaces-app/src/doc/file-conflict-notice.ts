/**
 * The doc page's notice that the doc's file changed during an edit and the
 * doc kept the edit. The same bar as "New version available"
 * (`stale-client.ts`): fixed over the page, so the text being typed does not
 * move, and up until it is dismissed.
 *
 * It says "an edit", not "your edit": every open page is told, and the edit
 * may be another person's or an agent's.
 */
import type { FileConflict } from '@claude-workspaces/core/mdx-component-runtime';
import type * as Y from 'yjs';
import { onFileConflict } from '../file-conflict.ts';

const KEPT = 'This doc’s file changed during an edit, and the doc kept the edit.';
const WITH_BACKUP =
  'The file’s version is saved as a backup; ask the board’s agent to bring it back.';
const NO_BACKUP =
  'The file’s version could not be saved as a backup; look for it in git or where it was written.';

/** The space kept between the notice and the top of the text, in px. */
const GAP = 8;

/** The bottom of the line being typed, or null when nothing has the caret. */
function caretBottom(): number | null {
  const field = document.activeElement;
  if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement)
    return field.getBoundingClientRect().bottom;
  const picked = document.getSelection();
  if (!picked?.rangeCount) return null;
  const caret = picked.getRangeAt(0).getClientRects()[0];
  if (caret) return caret.bottom;
  // An empty line has no caret box of its own.
  const at = picked.focusNode;
  const line = at instanceof Element ? at : at?.parentElement;
  return line ? line.getBoundingClientRect().bottom : null;
}

/** Move the bar to the top of the text when the caret is at or near it. */
function clearOfCaret(bar: HTMLElement): void {
  const caret = caretBottom();
  const box = bar.getBoundingClientRect();
  if (caret === null || caret < box.top - box.height) return;
  const text = document.getElementById('editor')?.getBoundingClientRect().top ?? 0;
  bar.style.top = `${Math.max(0, text) + GAP}px`;
  bar.style.bottom = 'auto';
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
  clearOfCaret(bar);
  return bar;
}

/** Show the notice at each conflict on `ydoc`'s file, one at a time, until
 *  the page leaves the doc. */
export function mountFileConflictNotice(ydoc: Y.Doc): void {
  let bar: HTMLElement | null = null;
  const off = onFileConflict(ydoc, (conflict) => {
    bar?.remove();
    bar = show(conflict);
  });
  ydoc.once('destroy', () => {
    off();
    bar?.remove();
  });
}
