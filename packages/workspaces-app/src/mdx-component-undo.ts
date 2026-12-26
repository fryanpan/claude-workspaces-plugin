/**
 * The undo stack of a component's own edits to its source
 * (`mdx-component-source.ts`).
 *
 * An undo puts words back where they stood. When somebody else, or a file, has
 * changed that place since, the words would stand loose between the steps or
 * run into theirs, or half of a tag would go. So that step is dropped and the
 * one before it is undone.
 */
import { tagReads } from '@claude-workspaces/core/prose';
import * as Y from 'yjs';

/** Typing with no pause this long is one undo step, as in the doc editor. */
const TYPING_RUN_MS = 500;

/** Yjs exports no name for it. Here it is any set of characters. */
type Chars = ReturnType<typeof Y.createDeleteSet>;

/** One step of an undo stack, as far as it is read here: undoing it takes out
 *  the first and puts back the second. */
interface Step {
  insertions: Chars;
  deletions: Chars;
  meta: Map<unknown, unknown>;
}

/** What everybody else put in and took out. */
interface Theirs {
  put: Chars;
  out: Chars;
}

const merged = (all: readonly Theirs[]): Theirs => ({
  put: Y.mergeDeleteSets(all.map((t) => t.put)),
  out: Y.mergeDeleteSets(all.map((t) => t.out)),
});

/** What `tr` put in the doc. */
function putBy(tr: Y.Transaction): Chars {
  const put = Y.createDeleteSet();
  for (const [client, end] of tr.afterState) {
    const clock = tr.beforeState.get(client) ?? 0;
    if (end > clock) put.clients.set(client, [{ clock, len: end - clock }]);
  }
  return put;
}

const charAt = (item: Y.Item, k: number) =>
  item.content instanceof Y.ContentString ? (item.content.str[k] ?? '') : '';

/** What a run that is more than words has in it. */
const STRUCTURE = /[\n<>{}"|=]/;

/** The text an undo leaves, as it is built up from left to right. */
class After {
  text = '';
  /** What the undo takes out since the last character it leaves. */
  private cut = '';
  /** Whether somebody else put in the last character it leaves on this line,
   *  spaces aside. */
  private theirs = false;
  /** Whether it takes a line, a tag or a string from beside words somebody else
   *  put in, which then stand on the line of others. */
  joins = false;

  takes(ch: string): void {
    this.cut += ch;
  }

  leaves(ch: string, theirs: boolean): void {
    this.text += ch;
    if (ch === '\n') [this.cut, this.theirs] = ['', false];
    if (ch.trim() === '') return;
    if (STRUCTURE.test(this.cut) && (theirs || this.theirs)) this.joins = true;
    [this.cut, this.theirs] = ['', theirs];
  }
}

export class SourceUndo {
  readonly manager: Y.UndoManager;
  /** The changes of everybody else, in order, those between two steps as one.
   *  A step's `meta` says how many there were when it was made. */
  private readonly theirs: Theirs[] = [];
  /** Whether a step was made since the last of them. */
  private fresh = true;
  readonly stop: () => void;

  /** `origin` is that of the component's own writes. */
  constructor(
    readonly text: Y.XmlText,
    origin: unknown,
  ) {
    // How long a pause ends a run of typing; a write cuts every other step.
    const manager = new Y.UndoManager(text, {
      trackedOrigins: new Set([origin]),
      captureTimeout: TYPING_RUN_MS,
    });
    const seen = (_event: Y.YTextEvent, tr: Y.Transaction) => {
      if (tr.origin === origin || tr.origin === manager) return;
      const change = { put: putBy(tr), out: tr.deleteSet };
      const last = this.fresh ? undefined : this.theirs.pop();
      this.theirs.push(last ? merged([last, change]) : change);
      this.fresh = false;
    };
    text.observe(seen);
    manager.on('stack-item-added', ({ stackItem }: { stackItem: Step }) => {
      stackItem.meta.set(this, this.theirs.length);
      this.fresh = true;
    });
    this.manager = manager;
    this.stop = () => {
      text.unobserve(seen);
      manager.destroy();
    };
  }

  step(verb: 'undo' | 'redo'): void {
    const steps: Step[] = verb === 'undo' ? this.manager.undoStack : this.manager.redoStack;
    for (let last = steps.at(-1); last && this.unplaced(last); last = steps.at(-1)) {
      steps.pop();
      // It stands for good now, so to the steps before it, it is as one of theirs.
      this.theirs.push({ put: last.insertions, out: last.deletions });
    }
    this.manager[verb]();
    // What is typed next is a step of its own.
    this.manager.stopCapturing();
  }

  /**
   * Whether somebody else changed the place of `step` since it was made: they
   * took out some of what it put in, put something in the middle of that, or
   * changed the place of what it would put back. There they took words out,
   * with nothing between that stays, or put some in, with no more than
   * whitespace between on that line. Or the undo would run their words into
   * others, or leave a tag that no longer reads as one.
   */
  private unplaced(step: Step): boolean {
    const since = this.theirs.slice(step.meta.get(this) as number | undefined);
    if (since.length === 0) return false;
    const { put, out } = merged(since);
    // Since the last character that stays.
    let [taken, back] = [false, false];
    // Whose the last words were: `goes` is what the undo takes out. `inside`
    // is what somebody else put after such words.
    const after = new After();
    let last: 'inside' | 'theirs' | 'back' | 'goes' | 'other' = 'other';
    for (let item = this.text._start; item !== null; item = item.right) {
      const { client, clock } = item.id;
      for (let k = 0; k < item.length; k++) {
        const id = Y.createID(client, clock + k);
        const goes = Y.isDeleted(step.insertions, id);
        const ch = charAt(item, k);
        if (item.deleted) {
          const theirs = Y.isDeleted(out, id);
          if (goes && theirs) return true;
          if (Y.isDeleted(step.deletions, id)) {
            if (!goes) after.leaves(ch, false);
            if (last === 'theirs' || last === 'inside') return true;
            [back, last] = [true, 'back'];
          } else if (theirs) taken = true;
          if (taken && back) return true;
        } else if (goes) {
          if (last === 'inside') return true;
          last = 'goes';
          after.takes(ch);
        } else {
          [taken, back] = [false, false];
          const theirs = Y.isDeleted(put, id);
          after.leaves(ch, theirs);
          if (ch === '\n' && (last === 'back' || last === 'theirs')) last = 'other';
          if (ch.trim() === '') continue;
          if (theirs && last === 'back') return true;
          if (!theirs) last = 'other';
          else if (last !== 'inside') last = last === 'goes' ? 'inside' : 'theirs';
        }
      }
    }
    return after.joins || (tagReads(this.text.toString()) && !tagReads(after.text));
  }
}
