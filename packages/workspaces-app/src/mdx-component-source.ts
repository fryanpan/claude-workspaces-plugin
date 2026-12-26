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
 * A change to the doc's file replaces the block. While a person edits, the
 * mount's source goes on in the block that came in its place, when one did
 * (`mdx-component-follow.ts`); the undo stack does not.
 *
 * Undo here covers only edits made through this object. The doc editor's
 * undo tracks only what was typed in the editor, so neither can undo the
 * other's changes, or another person's.
 */
import type {
  ComponentSource,
  SourceChange,
  SourceWrite,
} from '@claude-workspaces/core/mdx-component-runtime';
import { MDX_FLOW_LANGUAGE } from '@claude-workspaces/core/prose';
import type { Editor } from '@tiptap/core';
import type { Node as PMNode } from '@tiptap/pm/model';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import { docSaved } from './connection-state.ts';
import { onFileConflict } from './file-conflict.ts';
import { LiveRange, isGone, sourceText, successorOf } from './mdx-component-follow.ts';

/** Typing with no pause this long is one undo step, as in the doc editor. */
const TYPING_RUN_MS = 500;

const READ_ONLY = 'this page can only read the doc';
const GONE = 'this component is no longer in the doc';
const REPLACED = 'this drawing of the component was replaced by a newer one';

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

function callAll<A extends unknown[]>(fns: Iterable<(...args: A) => void>, ...args: A): void {
  for (const fn of [...fns]) {
    try {
      fn(...args);
    } catch (err) {
      console.error('[component] a source listener threw', err);
    }
  }
}

/** Call `fn` on each range `mine` still keeps. */
function eachRange(mine: Handed, fn: (range: LiveRange) => void): void {
  for (const ref of mine.ranges) {
    const range = ref.deref();
    if (range) fn(range);
    else mine.ranges.delete(ref);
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

/** What one mount holds. `used` is set the first time it reads or calls. */
interface Handed {
  used: boolean;
  text: Y.XmlText;
  /** What `text` held after its last change. */
  shown: string;
  /** The ranges it asked for, as long as it keeps them. */
  ranges: Set<WeakRef<LiveRange>>;
  listeners: Set<Parameters<ComponentSource['on']>[0]>;
  editHandlers: Set<(on: boolean) => void>;
  /** Ends each `onFileConflict` it asked for. */
  conflictStops: Set<() => void>;
  /** Stop watching `text`. */
  stop: () => void;
}

export class BlockSource {
  private readonly origin = { by: 'component-source' };
  private undoer: { text: Y.XmlText; manager: Y.UndoManager } | null = null;
  private handed: Handed | null = null;
  private resume: unknown;
  private on = false;
  /** The change of a file the listeners have yet to hear of. */
  private news: SourceChange[] = [];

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
      shown: '',
      ranges: new Set(),
      listeners: new Set(),
      editHandlers: new Set(),
      conflictStops: new Set(),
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
    mine.shown = sourceText(text);
    const seen = (e: Y.YTextEvent, tr: Y.Transaction) => {
      eachRange(mine, (r) => r.read());
      const next = sourceText(text);
      if (next === mine.shown) return;
      mine.shown = next;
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
      if (isGone(use())) return GONE;
      if (block.handed !== mine) return REPLACED;
      return this.opts.canWrite() ? null : READ_ONLY;
    };
    const step = (verb: 'undo' | 'redo') => {
      if (refusal() !== null) return;
      const undoer = this.undoFor(mine.text);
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
        const range = new LiveRange(ydoc, mine.text, at(from), Math.max(at(from), at(to)));
        mine.ranges.add(new WeakRef(range));
        return range;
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
      saved: () => !isGone(mine.text) && docSaved(ydoc),
      onFileConflict(fn) {
        if (block.handed !== mine) return () => {};
        const stop = onFileConflict(ydoc, fn);
        mine.conflictStops.add(stop);
        return () => {
          mine.conflictStops.delete(stop);
          stop();
        };
      },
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
      this.undoer?.manager.destroy();
      this.undoer = {
        text,
        // How long a pause ends a run of typing; `write` cuts every other step.
        manager: new Y.UndoManager(text, {
          trackedOrigins: new Set([this.origin]),
          captureTimeout: TYPING_RUN_MS,
        }),
      };
    }
    return this.undoer.manager;
  }

  /** The block being edited, or null. */
  get editedBlock(): unknown {
    const text = this.on ? this.handed?.text : undefined;
    return text && !isGone(text) ? text.parent : null;
  }

  /**
   * When `tr` replaced the block being edited, go on in the one that came in
   * its place. Called before the editor hears of `tr`, so that it can tell
   * which block the drawing now stands for; the listeners hear in `tell`.
   */
  follow(tr: Y.Transaction): void {
    const { handed } = this;
    if (!handed || !this.on || !isGone(handed.text)) return;
    const next = successorOf(tr, handed.text);
    if (!next) return;
    const was = handed.shown;
    this.watch(handed, next);
    const now = handed.shown;
    eachRange(handed, (r) => r.follow(was, next, now));
    // Its steps are of the block that went.
    this.undoer?.manager.destroy();
    this.undoer = null;
    const plan = planChanges(was, [{ from: 0, to: was.length, insert: now }]);
    this.news = 'error' in plan ? [] : plan;
  }

  /** Tell the listeners what `follow` found, once the editor shows it. */
  tell(): void {
    const { handed, news } = this;
    this.news = [];
    if (handed && news.length > 0) callAll(handed.listeners, handed.shown, 'elsewhere', news);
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
    for (const stop of handed.conflictStops) stop();
    const showed = this.on || handed.editHandlers.size > 0;
    handed.editHandlers.clear();
    this.on = false;
    if (showed) this.opts.changed();
  }

  destroy(): void {
    this.close();
    this.undoer?.manager.destroy();
    this.undoer = null;
  }
}
