import type { Editor } from '@tiptap/core';
import { type Change, applyChanges, changesBetween, mapPos } from '../src/rich-text/diff.ts';
import {
  type RichTextHandle,
  type RichTextOptions,
  type RichTextRange,
  type RichTextSource,
  createRichText,
} from '../src/rich-text/rich-text.ts';

/** A component's source, held in a string: ranges that move as text changes,
 *  an undo of this page's own edits, and a way to edit as somebody else. */
export class FakeSource implements RichTextSource {
  canWrite = true;
  /** Set to refuse the next writes with these words. */
  refusal: string | null = null;
  readonly edits: Change[][] = [];
  /** Whether each of `edits` was called typing. */
  readonly typing: boolean[] = [];
  private readonly ranges: { from: number; to: number }[] = [];
  private readonly listeners = new Set<(text: string, by: 'here' | 'elsewhere') => void>();
  private readonly undone: string[] = [];
  private readonly done: string[] = [];

  constructor(private value: string) {}

  text(): string {
    return this.value;
  }

  on(fn: (text: string, by: 'here' | 'elsewhere') => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** The live range that now reads `part`. */
  rangeOf(part: string): RichTextRange {
    const from = this.value.indexOf(part);
    if (from < 0) throw new Error(`not in the source: ${part}`);
    const at = { from, to: from + part.length };
    this.ranges.push(at);
    const text = () => this.value.slice(at.from, at.to);
    return {
      get from() {
        return at.from;
      },
      get to() {
        return at.to;
      },
      text,
    };
  }

  edit(
    changes: Change[],
    opts?: { typing?: boolean },
  ): { ok: true } | { ok: false; error: string } {
    if (this.refusal) return { ok: false, error: this.refusal };
    if (!this.canWrite) return { ok: false, error: 'This page is read only.' };
    this.edits.push(changes);
    this.typing.push(opts?.typing === true);
    this.done.push(this.value);
    this.undone.length = 0;
    this.change(changes, 'here');
    return { ok: true };
  }

  undo(): void {
    this.step(this.done, this.undone);
  }

  redo(): void {
    this.step(this.undone, this.done);
  }

  /** Somebody on another page replaces `find`. */
  elsewhere(find: string, replacement: string): void {
    const from = this.value.indexOf(find);
    if (from < 0) throw new Error(`not in the source: ${find}`);
    this.change([{ from, to: from + find.length, insert: replacement }], 'elsewhere');
  }

  private step(from: string[], to: string[]): void {
    const next = from.pop();
    if (next === undefined) return;
    to.push(this.value);
    this.change(changesBetween(this.value, next), 'here');
  }

  private change(changes: Change[], by: 'here' | 'elsewhere'): void {
    this.value = applyChanges(this.value, changes);
    for (const r of this.ranges) {
      r.from = mapPos(changes, r.from, -1);
      r.to = mapPos(changes, r.to, 1);
    }
    for (const fn of [...this.listeners]) fn(this.value, by);
  }
}

const open: RichTextHandle[] = [];

export function closeAll(): void {
  for (const h of open.splice(0)) h.destroy();
  document.body.innerHTML = '';
}

export interface Mounted {
  source: FakeSource;
  range: RichTextRange;
  handle: RichTextHandle;
  editor: Editor;
  host: HTMLElement;
}

/** The editor on `part` of `whole` (all of it when `part` is left out). */
export function mountOn(whole: string, part = whole, opts: RichTextOptions = {}): Mounted {
  const source = new FakeSource(whole);
  return mountSource(source, source.rangeOf(part), opts);
}

export function mountSource(
  source: FakeSource,
  range: RichTextRange,
  opts: RichTextOptions = {},
): Mounted {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const handle = createRichText(host, source, range, opts);
  open.push(handle);
  const dom = host.querySelector('.ProseMirror') as (HTMLElement & { editor: Editor }) | null;
  if (!dom) throw new Error('no editor');
  return { source, range, handle, editor: dom.editor, host };
}

/** The position just before `text` in the editor. */
export function startOf(editor: Editor, text: string): number {
  let at = -1;
  editor.state.doc.descendants((node, pos) => {
    if (at < 0 && node.isText && node.text?.includes(text)) at = pos + node.text.indexOf(text);
  });
  if (at < 0) throw new Error(`not in the editor: ${text}`);
  return at;
}

export const endOf = (editor: Editor, text: string): number => startOf(editor, text) + text.length;

/** Type `text` one letter at a time, through the input rules as a key would. */
export function type(editor: Editor, text: string, at?: number): void {
  if (at !== undefined) editor.commands.setTextSelection(at);
  for (const ch of text) {
    const { view } = editor;
    const { from, to } = view.state.selection;
    const insert = () => view.state.tr.insertText(ch, from, to);
    if (!view.someProp('handleTextInput', (f) => f(view, from, to, ch, insert))) {
      view.dispatch(insert());
    }
  }
}

/** Press a key such as `Enter` or `Mod-Shift-z`; whether the editor took it. */
export function press(editor: Editor, keys: string): boolean {
  const parts = keys.split('-');
  const mac = /Mac|iP(hone|[oa]d)/.test(navigator.platform);
  const event = new KeyboardEvent('keydown', {
    key: parts[parts.length - 1],
    shiftKey: parts.includes('Shift'),
    ctrlKey: parts.includes('Mod') && !mac,
    metaKey: parts.includes('Mod') && mac,
    bubbles: true,
    cancelable: true,
  });
  const { view } = editor;
  return view.someProp('handleKeyDown', (f) => f(view, event)) === true;
}

/** The words the editor shows, block by block. */
export const shown = (editor: Editor): string[] => {
  const out: string[] = [];
  editor.state.doc.forEach((node) => {
    if (node.textContent) out.push(node.textContent);
  });
  return out;
};
