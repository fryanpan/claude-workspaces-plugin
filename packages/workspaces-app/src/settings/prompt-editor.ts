/**
 * One prompt, open: the words, a Save, a Restore, and the default behind a
 * disclosure.
 *
 * Its own module for the same reason `board/review-criteria.ts` is one: the
 * behaviour worth pinning is what the field does when the read fails, when
 * the box is empty, and when the words that come back are not the words that
 * were sent — none of which is reachable from inside the page's boot.
 *
 * Three rules are carried over from that field verbatim, because each was
 * learned rather than chosen:
 *
 *  - A FAILED READ DISABLES THE BOX rather than emptying it. An empty box a
 *    reader then saves would write emptiness over words that are still there;
 *    a failed READ must never become a destructive WRITE.
 *  - AN EMPTY BOX IS REFUSED ON SAVE. Select-all-delete is a slip far more
 *    often than a request to send no instructions at all, and "the default"
 *    already has its own button.
 *  - A SAVE RE-READS rather than trusting what it sent. The server decides
 *    whether these words are now an override, and a restore has to come back
 *    with the default's own text to put in the box.
 *
 * Every prompt is markdown with `###` sections, so each box here is the
 * app's markdown composer (`md-composer.ts`) — the editor a comment is
 * written in — rather than a plain textarea. The textarea stays underneath
 * as the value, which is why none of the three rules above changed: `.value`
 * is still what Save sends and `.disabled` still disables. The read-only
 * words and the default use the same editor, disabled, so all three read
 * alike.
 *
 * AND THE READ WAITS FOR THE EDITOR. Every other composer opens empty, so the
 * plain textarea on screen until the chunk lands shows nothing worth hiding.
 * These boxes open holding words, and a textarea holding markdown paints the
 * `###` as `###` — measured at two frames of a staging load before the editor
 * swapped it. So `refresh` warms the chunk alongside the read and paints only
 * once both are in: the mount then happens in the microtask after the markup
 * goes in, and no frame in between reaches the screen. A chunk that is slow
 * or never arrives falls back to the plain box, as it always did.
 */

import { escapeHtml } from '@claude-workspaces/core';
import { TYPED_TEXT_SINCE } from '@claude-workspaces/core/comment-escapes';
import {
  attachMarkdownComposer,
  preloadComposerEditor,
  refreshMarkdownComposer,
} from '../md-composer.ts';
import type { PromptDetail, PromptsApi } from './prompts-api.ts';

/**
 * The Save button's own words.
 *
 * The promise this page makes — the change takes effect on the next call,
 * with no restart and no deploy — is invisible unless something says it, and
 * a caption under the button is the shape this page does not use. So the
 * button says it in its own label.
 *
 * "used from now on" and not "the next NOTE uses this", which is what the
 * label said until it was read on the review-criteria row: only one of the
 * seven prompts writes notes, and a label borrowed from the notetaker told
 * the other six a small lie about what they do.
 */
export const SAVE_LABEL = 'Save — used from now on';

export interface PromptEditorDeps {
  /** Where the pane paints. Owned by this module while it is mounted. */
  host: HTMLElement;
  api: PromptsApi;
  id: string;
  /** The board's one-line report. */
  toast: (message: string) => void;
}

export interface PromptEditorHandle {
  /** Read and paint. Awaited by the page and by tests. */
  refresh(): Promise<void>;
  /**
   * The prompt was saved elsewhere: re-read it, unless the reader has typed
   * into the box since it was painted or a save is on its way — their words
   * are the ones that matter, and their next save wins anyway.
   */
  changed(): Promise<void>;
  /** Resolves when any in-flight write has finished. Tests await it. */
  settled(): Promise<void>;
}

/** The marker beside the name, or nothing. The list uses the same word. */
function editedMark(detail: PromptDetail): string {
  return detail.isDefault ? '' : '<span class="prompt-edited">Edited</span>';
}

/**
 * Said beside "Edited" when the words in force were saved before the shipped
 * prompts became markdown: they are somebody's own words, kept as written,
 * and they read unlike the default because they predate it. Gone once they
 * are saved over.
 */
export const BEFORE_MARKDOWN_LABEL = 'Written before markdown';

function beforeMarkdownMark(detail: PromptDetail): string {
  return detail.writtenBeforeMarkdown && !detail.isDefault
    ? `<span class="prompt-before-md">${BEFORE_MARKDOWN_LABEL}</span>`
    : '';
}

/** A box for markdown. `disabled` makes it a read-only view of the words. */
function markdownBox(id: string, label: string, opts: { disabled?: boolean } = {}): string {
  return (
    `<textarea class="prompt-box" id="${id}" rows="12" spellcheck="false"` +
    ` aria-label="${escapeHtml(label)}"${opts.disabled ? ' disabled' : ''}></textarea>`
  );
}

function editorMarkup(detail: PromptDetail): string {
  const head =
    `<div class="prompt-editor-head">` +
    `<h2>${escapeHtml(detail.name)}</h2>` +
    editedMark(detail) +
    beforeMarkdownMark(detail) +
    `<span class="prompt-purpose">${escapeHtml(detail.purpose)}</span>` +
    '</div>';
  // A prompt this page does not edit shows its words and no box to type in.
  // The thread summary is the one: it is versioned, and an edit marks every
  // stored summary stale, so the next backfill re-pays for all of them.
  const body = detail.editable
    ? markdownBox('prompt-box', detail.name) +
      `<div class="prompt-actions">` +
      `<button type="button" class="prompt-btn prompt-btn-primary" id="prompt-save">${escapeHtml(SAVE_LABEL)}</button>` +
      `<button type="button" class="prompt-btn" id="prompt-restore">Restore default</button>` +
      '</div>'
    : `<div class="prompt-readonly">${markdownBox('prompt-readonly', detail.name, { disabled: true })}</div>`;
  // A prompt nobody can edit has no override, so its default is the text
  // already on the screen. The disclosure would open onto the same words.
  const shipped = detail.editable
    ? `<details class="prompt-default-view">` +
      '<summary>Show the default</summary>' +
      markdownBox('prompt-default', `${detail.name}, default`, { disabled: true }) +
      '</details>'
    : '';
  return `<div class="prompt-editor">${head}${body}${shipped}</div>`;
}

export function mountPromptEditor(deps: PromptEditorDeps): PromptEditorHandle {
  const { host, api, id, toast } = deps;
  let inFlight: Promise<void> | null = null;
  /** The words the box last got from the server. A save that comes back with
   *  different words (a restore) repaints; one that agrees leaves the
   *  reader's cursor where it is. */
  let painted: PromptDetail | null = null;

  /** Put words in a markdown box and show them in its editor. A box already
   *  holding these words is left alone, so a save that agrees with what was
   *  typed leaves the caret where it is. */
  function fill(id: string, words: string): void {
    const box = host.querySelector(`#${id}`) as HTMLTextAreaElement | null;
    if (!box) return;
    const same = box.value === words;
    // Saved words, not unsent ones (account/unsent.ts). Set first: it is the
    // value too, in a box nobody has typed in.
    box.defaultValue = words;
    if (same) return;
    box.value = words;
    refreshMarkdownComposer(box);
  }

  function paint(read: PromptDetail): void {
    // The box once saved a typed `<` as `&lt;`. A prompt with no saved time may
    // hold one typed on purpose, so it is left as it is.
    const old = read.savedAt !== undefined && read.savedAt < TYPED_TEXT_SINCE;
    const typed = (m: string) => (m === '&lt;' ? '<' : m === '&gt;' ? '>' : m);
    const value = old ? read.value.replace(/`[^`]+`|&[lg]t;/g, typed) : read.value;
    const detail = { ...read, value };
    const first = painted === null || painted.editable !== detail.editable;
    if (first) host.innerHTML = editorMarkup(detail);
    painted = detail;
    const head = host.querySelector('.prompt-editor-head');
    head?.querySelector('.prompt-edited')?.remove();
    head?.querySelector('.prompt-before-md')?.remove();
    head
      ?.querySelector('h2')
      ?.insertAdjacentHTML('afterend', editedMark(detail) + beforeMarkdownMark(detail));
    const box = host.querySelector('#prompt-box') as HTMLTextAreaElement | null;
    if (box) box.disabled = false;
    fill('prompt-box', detail.value);
    fill('prompt-readonly', detail.value);
    fill('prompt-default', detail.default);
    if (first) {
      // After the words are in, so each editor mounts already holding them.
      for (const ta of host.querySelectorAll<HTMLTextAreaElement>('textarea.prompt-box')) {
        attachMarkdownComposer(ta);
      }
      wire();
    }
  }

  function disable(message: string): void {
    // Disabled, not emptied. See the header: a failed read must never become
    // a destructive write.
    const box = host.querySelector('#prompt-box') as HTMLTextAreaElement | null;
    const save = host.querySelector('#prompt-save') as HTMLButtonElement | null;
    const restore = host.querySelector('#prompt-restore') as HTMLButtonElement | null;
    if (box) box.disabled = true;
    if (save) save.disabled = true;
    if (restore) restore.disabled = true;
    if (!box && !painted) host.innerHTML = `<div class="prompt-editor"><p>${message}</p></div>`;
    toast(message);
  }

  async function refresh(): Promise<void> {
    // Both start together: the words and the editor that will show them. See
    // the header — painting the words before the editor exists paints
    // markdown source, and this page is read far more often than it is typed
    // in.
    const editorReady = preloadComposerEditor();
    const detail = await api.detail(id);
    // A read that failed has no words to hold back, so it says so at once.
    // Waiting on a chunk nothing will be painted into would sit on a blank
    // pane for the preload's whole timeout and then report the same failure.
    if (!detail) {
      disable('Could not read this prompt — reload to try again.');
      return;
    }
    await editorReady;
    paint(detail);
  }

  async function write(value: string | null): Promise<void> {
    const res = await api.save(id, value);
    if (!res.ok) {
      toast(res.message ?? 'Could not save the prompt');
      return;
    }
    await refresh();
    toast(value === null ? 'Back to the default' : 'Saved');
  }

  function run(value: string | null): void {
    inFlight = write(value).finally(() => {
      inFlight = null;
    });
  }

  function wire(): void {
    host.querySelector('#prompt-save')?.addEventListener('click', () => {
      const box = host.querySelector('#prompt-box') as HTMLTextAreaElement | null;
      const value = (box?.value ?? '').trim();
      if (value === '') {
        toast('A prompt cannot be empty — use “Restore default” instead');
        return;
      }
      run(value);
    });
    host.querySelector('#prompt-restore')?.addEventListener('click', () => run(null));
  }

  async function changed(): Promise<void> {
    if (inFlight) return;
    const box = host.querySelector('#prompt-box') as HTMLTextAreaElement | null;
    if (box && painted && box.value !== painted.value) return;
    await refresh();
  }

  return {
    refresh,
    changed,
    settled: async () => {
      await inFlight;
    },
  };
}
