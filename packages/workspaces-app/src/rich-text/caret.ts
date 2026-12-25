/**
 * Where a selection belongs once the document under it was brought to a new
 * one. ProseMirror follows a caret through replaced blocks by position; when
 * somebody else splits a paragraph or puts blocks before it, the words the
 * caret stood in are in another block, so it is followed by its letters.
 */
import type { Node as PMNode } from '@tiptap/pm/model';
import { type Selection, TextSelection, type Transaction } from '@tiptap/pm/state';
import { type Run, matchRuns } from './diff.ts';

/** Every letter with the position after it. A block's start counts as one. */
function lettersOf(doc: PMNode): { text: string[]; after: number[] } {
  const text: string[] = [];
  const after: number[] = [];
  doc.descendants((node, pos) => {
    if (node.isTextblock) {
      text.push('\n');
      after.push(pos + 1);
    } else if (node.isText) {
      const words = node.text ?? '';
      for (let i = 0; i < words.length; i++) {
        text.push(words[i] as string);
        after.push(pos + i + 1);
      }
    } else if (node.isInline) {
      text.push(node.type.name);
      after.push(pos + node.nodeSize);
    }
  });
  return { text, after };
}

/** Which letter of the new text the `n`th of the old one became, or the last
 *  one before it that is still there. */
function follow(runs: Run[], n: number): number {
  let out = 0;
  for (const run of runs) {
    if (run.a > n) break;
    out = run.b + Math.min(n - run.a, run.n - 1);
  }
  return out;
}

/** Put `selection`, made in `was`, on the same letters of `tr`'s document. */
export function keepSelection(tr: Transaction, was: PMNode, selection: Selection): void {
  if (!(selection instanceof TextSelection)) return;
  // A caret on an empty line has no letters to go by.
  if (selection.$from.parent.content.size === 0) return;
  const old = lettersOf(was);
  const now = lettersOf(tr.doc);
  const runs = matchRuns(old.text, now.text);
  const place = (pos: number): number | null => {
    let n = old.after.length - 1;
    while (n > 0 && (old.after[n] ?? 0) > pos) n--;
    return now.after[follow(runs, n)] ?? null;
  };
  const anchor = place(selection.anchor);
  const head = place(selection.head);
  if (anchor === null || head === null) return;
  tr.setSelection(TextSelection.between(tr.doc.resolve(anchor), tr.doc.resolve(head)));
}
