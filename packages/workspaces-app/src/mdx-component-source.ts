/**
 * A component's own source, as the `source` argument its mount is handed
 * (`ComponentSource` in `core/mdx-component-runtime.ts`).
 *
 * The source is the one Y.XmlText inside the tag's `mdx-flow` code block, so
 * a write is a set of inserts and deletes in that text and merges with what
 * another page types there. The text is found by the block's place in the
 * doc, never by its words, since a doc can hold the same tag twice.
 *
 * One `BlockSource` lives as long as the block's `ComponentMount` and hands
 * each mount a `ComponentSource` of its own. The undo stack is the block's,
 * so it outlasts a remount; listeners are the mount's and end with it.
 *
 * Undo here covers only edits made through this object. The doc editor's
 * undo tracks only what was typed in the editor, so neither can undo the
 * other's changes, or another person's.
 */
import type {
  ComponentSource,
  SourceChange,
  SourceRange,
  SourceWrite,
} from '@claude-workspaces/core/mdx-component-runtime';
import { MDX_FLOW_LANGUAGE } from '@claude-workspaces/core/prose';
import type { Editor } from '@tiptap/core';
import type { Node as PMNode } from '@tiptap/pm/model';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import { docSaved } from './connection-state.ts';

/** Typing with no pause this long is one undo step, as in the doc editor. */
const TYPING_RUN_MS = 500;

const READ_ONLY = 'this page can only read the doc';
const GONE = 'this component is no longer in the doc';
const REPLACED = 'this drawing of the component was replaced by a newer one';

/** The text a Y.XmlText holds, without the tags `toString` writes for marks. */
export function sourceText(text: Y.XmlText): string {
  let s = '';
  for (const op of text.toDelta() as Array<{ insert?: unknown }>) {
    if (typeof op.insert === 'string') s += op.insert;
  }
  return s;
}

/** Whether `node` has the `synced` children the synced doc holds. The editor
 *  shows an empty paragraph after a doc that ends in a code block, which StarterKit
 *  adds and which is not synced until somebody types. */
function sameChildren(node: PMNode, synced: number): boolean {
  const extra = node.childCount - synced;
  const last = node.lastChild;
  return extra === 0 || (extra === 1 && last?.type.name === 'paragraph' && last.childCount === 0);
}

/**
 * The Y.XmlText of the `mdx-flow` block at `pos`, or null when the editor and
 * the synced doc do not agree on it. The editor's doc mirrors the synced one
 * child for child, so the block's path in one is its path in the other.
 */
export function blockTextAt(editor: Editor, pos: number | undefined): Y.XmlText | null {
  const sync = ySyncPluginKey.getState(editor.state) as { type?: Y.XmlFragment } | undefined;
  const { doc } = editor.state;
  if (!sync?.type || pos === undefined || pos < 0 || pos >= doc.content.size) return null;
  const node = doc.nodeAt(pos);
  if (node?.type.name !== 'codeBlock' || node.attrs.language !== MDX_FLOW_LANGUAGE) return null;
  const at = doc.resolve(pos);
  let here: Y.XmlFragment = sync.type;
  for (let d = 0; d <= at.depth; d++) {
    const kids = here.toArray();
    if (!sameChildren(at.node(d), kids.length)) return null;
    const next = kids[at.index(d)];
    if (!(next instanceof Y.XmlElement)) return null;
    here = next;
  }
  const inside = here.toArray();
  const text = inside[0];
  if (inside.length !== 1 || !(text instanceof Y.XmlText)) return null;
  return sourceText(text) === node.textContent ? text : null;
}

const isGone = (text: Y.XmlText) => text._item === null || text._item.deleted;

/** Whether `at` falls between the two halves of one character. */
const splitsPair = (s: string, at: number) =>
  at > 0 && at < s.length && /^[\uD800-\uDBFF][\uDC00-\uDFFF]$/.test(s.slice(at - 1, at + 1));

/** `changes` in order with what each leaves unchanged trimmed off, or why the
 *  whole set is refused. */
export function planChanges(
  now: string,
  changes: readonly SourceChange[],
): SourceChange[] | { error: string } {
  const sorted = [...changes].sort((a, b) => a.from - b.from || a.to - b.to);
  const out: SourceChange[] = [];
  let last = 0;
  for (const { from, to, insert } of sorted) {
    if (!Number.isInteger(from) || !Number.isInteger(to) || typeof insert !== 'string')
      return { error: 'a change needs whole numbers `from` and `to` and a string `insert`' };
    if (from < 0 || to < from || to > now.length)
      return { error: `a change from ${from} to ${to} is outside the source (0 to ${now.length})` };
    if (from < last) return { error: `two changes overlap at ${from}` };
    if (splitsPair(now, from) || splitsPair(now, to))
      return { error: `a change from ${from} to ${to} cuts a character in half` };
    last = to;
    const old = now.slice(from, to);
    let head = 0;
    while (head < old.length && head < insert.length && old[head] === insert[head]) head++;
    if (splitsPair(old, head) || splitsPair(insert, head)) head--;
    let tail = 0;
    const room = Math.min(old.length, insert.length) - head;
    while (tail < room && old[old.length - 1 - tail] === insert[insert.length - 1 - tail]) tail++;
    if (splitsPair(old, old.length - tail) || splitsPair(insert, insert.length - tail)) tail--;
    const change = {
      from: from + head,
      to: to - tail,
      insert: insert.slice(head, insert.length - tail),
    };
    if (change.to > change.from || change.insert !== '') out.push(change);
  }
  return out;
}

/** What `event` changed, in the text before it. */
function changesOf(event: Y.YTextEvent): SourceChange[] {
  const out: SourceChange[] = [];
  let at = 0;
  let open: SourceChange | null = null;
  for (const op of event.delta) {
    if (op.retain) {
      at += op.retain;
      open = null;
      continue;
    }
    if (!open) {
      open = { from: at, to: at, insert: '' };
      out.push(open);
    }
    if (typeof op.insert === 'string') open.insert += op.insert;
    at += op.delete ?? 0;
    open.to = at;
  }
  return out;
}

/** Whether the character that holds `end` was deleted. One undo put back is
 *  another item, which the old one names. */
function lost(doc: Y.Doc, end: Y.RelativePosition): boolean {
  if (!end.item) return false;
  let id = end.item;
  for (;;) {
    const item = Y.getItem(doc.store, id);
    if (!(item instanceof Y.Item) || !item.redone) return item.deleted;
    id = Y.createID(item.redone.client, item.redone.clock + id.clock - item.id.clock);
  }
}

/** Whether something `entry` would put back in `text` stood beside words that
 *  `theirs`, a change by somebody else, took out: with those gone its place is
 *  too, and it would stand loose between the steps or on their new words. */
function unplaced(text: Y.XmlText, entry: Restores, theirs: DeleteSet): boolean {
  let beside = false;
  // Whether the last deleted run held something `entry` would put back.
  let back = false;
  for (let item = text._start; item !== null; item = item.right) {
    if (!item.deleted) {
      if (beside && back) return true;
      [beside, back] = [false, false];
      continue;
    }
    const { client, clock } = item.id;
    for (let k = 0; k < item.length; k++) {
      const id = Y.createID(client, clock + k);
      if (Y.isDeleted(entry.deletions, id)) back = true;
      else if (Y.isDeleted(theirs, id)) beside = true;
    }
  }
  return beside && back;
}

/** A range of `text` whose ends are held by the characters just outside it. */
function liveRange(doc: Y.Doc, text: Y.XmlText, a: number, b: number): SourceRange {
  const start = Y.createRelativePositionFromTypeIndex(text, a, -1);
  const end = Y.createRelativePositionFromTypeIndex(text, b, 0);
  let from = a;
  let to = b;
  const read = () => {
    const s = Y.createAbsolutePositionFromRelativePosition(start, doc);
    const e = Y.createAbsolutePositionFromRelativePosition(end, doc);
    if (s?.type !== text || e?.type !== text) return;
    from = s.index;
    to = Math.max(s.index, e.index);
  };
  return {
    get from() {
      read();
      return from;
    },
    get to() {
      read();
      return to;
    },
    get gone() {
      if (isGone(text)) return true;
      read();
      return from === to && (lost(doc, start) || lost(doc, end));
    },
    text() {
      read();
      return sourceText(text).slice(from, to);
    },
  };
}

function callAll<A extends unknown[]>(fns: Iterable<(...args: A) => void>, ...args: A): void {
  for (const fn of [...fns]) {
    try {
      fn(...args);
    } catch (err) {
      console.error('[component] a source listener threw', err);
    }
  }
}

export interface BlockSourceOptions {
  ydoc: Y.Doc;
  canWrite: () => boolean;
  /** The block's text now, or null when it cannot be told. */
  locate: () => Y.XmlText | null;
  /** Editing went on or off, or the component took or gave back the button. */
  changed: () => void;
}

type DeleteSet = ReturnType<typeof Y.createDeleteSet>;

/** One step of an undo stack, as far as it is read here. */
interface Restores {
  deletions: DeleteSet;
}

interface Undoer {
  text: Y.XmlText;
  manager: Y.UndoManager;
  /** What everybody else took out since the manager was made. */
  theirs: DeleteSet;
  stop: () => void;
}

/** What one mount holds. `used` is set the first time it reads or calls. */
interface Handed {
  used: boolean;
  text: Y.XmlText;
  listeners: Set<Parameters<ComponentSource['on']>[0]>;
  editHandlers: Set<(on: boolean) => void>;
  /** Stop watching `text`. */
  stop: () => void;
}

export class BlockSource {
  private readonly origin = { by: 'component-source' };
  private undoer: Undoer | null = null;
  private handed: Handed | null = null;
  private resume: unknown;
  private on = false;

  constructor(private readonly opts: BlockSourceOptions) {}

  /** Whether the component said a person is editing in it. */
  get editing(): boolean {
    return this.on;
  }

  /** Whether the component took over the board's Edit button. */
  get tookButton(): boolean {
    return (this.handed?.editHandlers.size ?? 0) > 0;
  }

  /** Tell the component its Edit or Done was tapped. */
  tap(on: boolean): void {
    callAll(this.handed?.editHandlers ?? [], on);
  }

  /** The source for a mount being made now. */
  open(): ComponentSource | undefined {
    this.close();
    const text = this.opts.locate();
    if (!text) return undefined;
    const mine: Handed = {
      used: false,
      text,
      listeners: new Set(),
      editHandlers: new Set(),
      stop: () => {},
    };
    this.watch(mine, text);
    this.handed = mine;
    const resume = this.resume;
    this.resume = undefined;
    return this.sourceFor(mine, resume);
  }

  private watch(mine: Handed, text: Y.XmlText): void {
    mine.stop();
    mine.text = text;
    let shown = sourceText(text);
    const seen = (e: Y.YTextEvent, tr: Y.Transaction) => {
      const next = sourceText(text);
      if (next === shown) return;
      shown = next;
      const { origin } = tr;
      const here = origin === this.origin || (!!origin && origin === this.undoer?.manager);
      callAll(mine.listeners, next, here ? 'here' : 'elsewhere', changesOf(e));
    };
    text.observe(seen);
    mine.stop = () => text.unobserve(seen);
  }

  private sourceFor(mine: Handed, resume: unknown): ComponentSource {
    const { ydoc } = this.opts;
    const block = this;
    const use = () => {
      mine.used = true;
      return mine.text;
    };
    /** Why `mine` may not write now, or null. */
    const refusal = (): string | null => {
      // No drawing took over from one whose tag went, so it was not replaced.
      if (isGone(use()) && (block.handed ?? mine) === mine) return GONE;
      if (block.handed !== mine) return REPLACED;
      return this.opts.canWrite() ? null : READ_ONLY;
    };
    const step = (verb: 'undo' | 'redo') => {
      if (refusal() !== null) return;
      const undoer = this.undoFor(mine.text);
      const steps: Restores[] = verb === 'undo' ? undoer.undoStack : undoer.redoStack;
      const { theirs } = this.undoer as Undoer;
      const lastUnplaced = () => {
        const last = steps.at(-1);
        return last !== undefined && unplaced(mine.text, last, theirs);
      };
      while (lastUnplaced()) steps.pop();
      undoer[verb]();
      // What is typed next is a step of its own.
      undoer.stopCapturing();
    };
    return {
      get canWrite() {
        return refusal() === null;
      },
      text: () => sourceText(use()),
      on(fn) {
        use();
        if (block.handed === mine) mine.listeners.add(fn);
        return () => mine.listeners.delete(fn);
      },
      range(from, to) {
        const size = sourceText(use()).length;
        const at = (n: number) => Math.min(size, Math.max(0, Math.trunc(n) || 0));
        return liveRange(ydoc, mine.text, at(from), Math.max(at(from), at(to)));
      },
      edit: (changes, opts) => {
        const why = refusal();
        if (why !== null) return { ok: false, error: why };
        return this.write(mine.text, changes, opts?.typing === true);
      },
      undo: () => step('undo'),
      redo: () => step('redo'),
      onEdit(fn) {
        use();
        if (block.handed !== mine) return () => {};
        mine.editHandlers.add(fn);
        block.opts.changed();
        return () => {
          if (mine.editHandlers.delete(fn) && block.handed === mine) block.opts.changed();
        };
      },
      setEditing: (on, resumeWith) => {
        const why = refusal();
        if (block.handed !== mine || (on && why !== null)) return;
        if (on === this.on) return;
        if (!on) this.resume = resumeWith;
        this.on = on;
        this.opts.changed();
      },
      resume,
      saved: () => docSaved(ydoc),
    };
  }

  private write(text: Y.XmlText, changes: readonly SourceChange[], typing: boolean): SourceWrite {
    const now = sourceText(text);
    if (text.length !== now.length)
      return { ok: false, error: 'the source holds something that is not text' };
    const plan = planChanges(now, changes);
    if ('error' in plan) return { ok: false, error: plan.error };
    if (plan.length === 0) return { ok: true };
    // Made before the write, so the write is on its stack.
    const undoer = this.undoFor(text);
    if (!typing) undoer.stopCapturing();
    this.opts.ydoc.transact(() => {
      // Last first, so the offsets of the ones before it still hold.
      for (const { from, to, insert } of plan.reverse()) {
        if (to > from) text.delete(from, to - from);
        if (insert !== '') text.insert(from, insert);
      }
    }, this.origin);
    if (!typing) undoer.stopCapturing();
    return { ok: true };
  }

  private undoFor(text: Y.XmlText): Y.UndoManager {
    if (this.undoer?.text !== text) {
      this.dropUndoer();
      // How long a pause ends a run of typing; `write` cuts every other step.
      const manager = new Y.UndoManager(text, {
        trackedOrigins: new Set([this.origin]),
        captureTimeout: TYPING_RUN_MS,
      });
      const undoer: Undoer = { text, manager, theirs: Y.createDeleteSet(), stop: () => {} };
      const seen = (_e: Y.YTextEvent, tr: Y.Transaction) => {
        if (tr.origin === this.origin || tr.origin === manager || tr.deleteSet.clients.size === 0) {
          return;
        }
        undoer.theirs = Y.mergeDeleteSets([undoer.theirs, tr.deleteSet]);
      };
      text.observe(seen);
      undoer.stop = () => text.unobserve(seen);
      this.undoer = undoer;
    }
    return this.undoer.manager;
  }

  private dropUndoer(): void {
    this.undoer?.stop();
    this.undoer?.manager.destroy();
    this.undoer = null;
  }

  /** Whether the editor made `node` from another block than the mount's. */
  isOther(node: PMNode, made: ReadonlyMap<unknown, unknown>): boolean {
    const mine = this.handed?.text.parent;
    if (!mine || made.get(mine) === node) return false;
    for (const [type, from] of made) if (from === node) return type !== mine;
    return false;
  }

  /** Whether `type` is the text the mount was handed. */
  holds(type: unknown): boolean {
    return this.handed?.text === type;
  }

  /** Forget what the last edit left for a mount that is not coming. */
  dropResume(): void {
    this.resume = undefined;
  }

  /**
   * Whether the block now holds another text than the mount was handed: the
   * editor keeps one view for whichever of two equal tags is left when the
   * other is deleted, and a moved block is a new text. A mount that used its
   * source has to be drawn again; one that has not is given the new text.
   */
  moved(): boolean {
    const { handed } = this;
    const text = handed && this.opts.locate();
    if (!handed || !text || text === handed.text) return false;
    if (!handed.used) this.watch(handed, text);
    return handed.used;
  }

  /** End the mount's hold on its source. */
  close(): void {
    const { handed } = this;
    if (!handed) return;
    this.handed = null;
    handed.stop();
    handed.listeners.clear();
    const showed = this.on || handed.editHandlers.size > 0;
    handed.editHandlers.clear();
    this.on = false;
    if (showed) this.opts.changed();
  }

  destroy(): void {
    this.close();
    this.dropUndoer();
  }
}
