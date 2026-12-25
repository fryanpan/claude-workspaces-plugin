/**
 * Bring an editor's document to a newly read one in place, changing only what
 * differs, so the caret, the selection and an empty line somebody just opened
 * stay where they are.
 */
import { Fragment, Mark, type Node as PMNode, Slice } from '@tiptap/pm/model';
import type { Transaction } from '@tiptap/pm/state';
import { matchRuns } from './diff.ts';

interface Placed {
  node: PMNode;
  pos: number;
}

/**
 * Add to `tr` the steps that turn its document's blocks into `next`'s.
 * `same` says two blocks need no change; `keep` says a block of the current
 * document is only this person's (an empty line) and is left alone.
 */
export function patchDoc(
  tr: Transaction,
  next: PMNode,
  same: (a: PMNode, b: PMNode) => boolean,
  keep: (node: PMNode, pos: number) => boolean,
): void {
  const old: Placed[] = [];
  tr.doc.forEach((node, pos) => {
    if (!keep(node, pos)) old.push({ node, pos });
  });
  patchList(tr, old, childrenOf(next), 0, same);
}

function childrenOf(node: PMNode): PMNode[] {
  const out: PMNode[] = [];
  node.forEach((child) => out.push(child));
  return out;
}

/** Work from the end, so a position not reached yet is still right. */
function patchList(
  tr: Transaction,
  old: Placed[],
  next: PMNode[],
  start: number,
  same: (a: PMNode, b: PMNode) => boolean,
): void {
  const runs = matchRuns<Placed | PMNode>(old, next, (a, b) =>
    same((a as Placed).node, b as PMNode),
  );
  let x = old.length;
  let y = next.length;
  for (const run of [{ a: 0, b: 0, n: 0 }, ...runs].reverse()) {
    const a0 = run.a + run.n;
    const b0 = run.b + run.n;
    const pairs = Math.min(x - a0, y - b0);
    const lastPair = old[a0 + pairs - 1];
    const after = lastPair ? lastPair.pos + lastPair.node.nodeSize : start;
    const extraOld = old.slice(a0 + pairs, x);
    const extraNext = next.slice(b0 + pairs, y);
    for (const { node, pos } of extraOld.reverse()) tr.delete(pos, pos + node.nodeSize);
    if (extraNext.length > 0) tr.insert(after, extraNext);
    for (let k = pairs - 1; k >= 0; k--) {
      const was = old[a0 + k];
      const now = next[b0 + k];
      if (was && now) patchNode(tr, was, now);
    }
    x = run.a;
    y = run.b;
  }
}

function patchNode(tr: Transaction, { node, pos }: Placed, next: PMNode): void {
  if (node.eq(next)) return;
  const prose = (n: PMNode) => n.isTextblock && !n.type.spec.code;
  if (prose(node) && prose(next)) {
    patchInline(tr, node, next, pos + 1);
    if (!node.sameMarkup(next)) tr.setNodeMarkup(pos, next.type, next.attrs);
  } else if (!node.sameMarkup(next) || node.isLeaf) {
    tr.replaceWith(pos, pos + node.nodeSize, next);
  } else if (node.isTextblock) {
    patchInline(tr, node, next, pos + 1);
  } else {
    const old: Placed[] = [];
    node.forEach((child, offset) => old.push({ node: child, pos: pos + 1 + offset }));
    patchList(tr, old, childrenOf(next), pos + 1, (a, b) => a.eq(b));
  }
}

/** One entry per position: a letter, or a node that is not text. */
function lettersOf(block: PMNode): string[] {
  const out: string[] = [];
  block.forEach((child) => {
    if (child.isText) out.push(...(child.text ?? '').split(''));
    else out.push(`${child.type.name} ${JSON.stringify(child.attrs)}`);
  });
  return out;
}

function patchInline(tr: Transaction, node: PMNode, next: PMNode, start: number): void {
  const a = lettersOf(node);
  const b = lettersOf(next);
  let x = a.length;
  let y = b.length;
  for (const run of [{ a: 0, b: 0, n: 0 }, ...matchRuns(a, b)].reverse()) {
    const from = run.a + run.n;
    const at = run.b + run.n;
    if (x > from || y > at) {
      // Spaces typed last: the source does not hold them until a word follows.
      const typed = x === a.length && y === at && a.slice(from).every((ch) => ch === ' ');
      if (!typed) {
        tr.replace(start + from, start + x, new Slice(next.content.cut(at, y), 0, 0));
      }
    }
    x = run.a;
    y = run.b;
  }
  // The letters now agree; bring each run's marks along without replacing it.
  let offset = start;
  next.forEach((child) => {
    const from = offset;
    const to = from + child.nodeSize;
    offset = to;
    let agrees = true;
    tr.doc.nodesBetween(from, to, (n) => {
      if (n.isInline && !Mark.sameSet(n.marks, child.marks)) agrees = false;
    });
    if (agrees) return;
    tr.removeMark(from, to);
    for (const mark of child.marks) tr.addMark(from, to, mark);
    // Code inside bold: the editor's own marks would not go together.
    const now = tr.doc.nodeAt(from);
    if (now && !Mark.sameSet(now.marks, child.marks)) tr.replaceWith(from, to, child);
  });
}

/** Replace everything, for a document the steps above did not bring round. */
export function replaceDoc(tr: Transaction, next: PMNode): void {
  tr.replaceWith(0, tr.doc.content.size, Fragment.from(next.content));
}

/** The end of what changed between two documents, in the second. */
export function endOfChange(was: PMNode, now: PMNode): number | null {
  const start = now.content.findDiffStart(was.content);
  if (start === null) return null;
  const end = now.content.findDiffEnd(was.content);
  return Math.max(start, end?.a ?? start);
}
