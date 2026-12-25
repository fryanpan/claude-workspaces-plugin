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
  const links: { a: number; b: number; same: boolean }[] = [];
  let x = 0;
  let y = 0;
  for (const run of [...runs, { a: old.length, b: next.length, n: 0 }]) {
    const was = old.slice(x, run.a).map((o) => o.node);
    for (const [i, j] of likeliest(was, next.slice(y, run.b))) {
      links.push({ a: x + i, b: y + j, same: false });
    }
    for (let k = 0; k < run.n; k++) links.push({ a: run.a + k, b: run.b + k, same: true });
    x = run.a + run.n;
    y = run.b + run.n;
  }
  for (const link of [{ a: -1, b: -1, same: true }, ...links].reverse()) {
    const was = old[link.a];
    const now = next[link.b];
    const extraNext = next.slice(link.b + 1, y);
    for (const { node, pos } of old.slice(link.a + 1, x).reverse()) {
      tr.delete(pos, pos + node.nodeSize);
    }
    if (extraNext.length > 0) tr.insert(was ? was.pos + was.node.nodeSize : start, extraNext);
    if (was && now && !link.same) patchNode(tr, was, now);
    x = link.a;
    y = link.b;
  }
}

/** Past this many comparisons, blocks are paired in order. */
const MAX_COMPARED = 2500;

/** Which of `was` became which of `now`, in order: the pairing that shares
 *  the most letters, so a caret stays with its words when blocks arrive
 *  beside them. */
function likeliest(was: PMNode[], now: PMNode[]): [number, number][] {
  const n = was.length;
  const m = now.length;
  if ((n === 1 && m === 1) || n * m > MAX_COMPARED) {
    return was.slice(0, m).map((_, i) => [i, i]);
  }
  const a = was.map((node) => node.textContent);
  const b = now.map((node) => node.textContent);
  const like = (i: number, j: number) => {
    const sameType = was[i]?.type === now[j]?.type ? 1 : 0;
    return 1 + sameType + 2 * sharedEnds(a[i] ?? '', b[j] ?? '');
  };
  /** `best[i][j]`: the most shared by the blocks from i and from j on. */
  const best = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  const at = (i: number, j: number) => best[i]?.[j] ?? 0;
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      const row = best[i] as number[];
      row[j] = Math.max(at(i + 1, j), at(i, j + 1), like(i, j) + at(i + 1, j + 1));
    }
  }
  const out: [number, number][] = [];
  for (let i = 0, j = 0; i < n && j < m; ) {
    if (at(i, j) === like(i, j) + at(i + 1, j + 1)) out.push([i++, j++]);
    else if (at(i, j) === at(i + 1, j)) i++;
    else j++;
  }
  return out;
}

/** How many letters two strings share at their start and end. */
function sharedEnds(a: string, b: string): number {
  const most = Math.min(a.length, b.length);
  let head = 0;
  while (head < most && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < most - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  return head + tail;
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
