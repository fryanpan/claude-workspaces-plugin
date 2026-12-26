/**
 * The changes that turn one MDX tag's source into another's, made so that a
 * range somebody holds on a piece of it still covers exactly the words it was
 * made on, or nothing.
 *
 * Such a range is held by the characters just outside it, and what a person
 * types goes to where the range is. A diff of letters is free to match one
 * step's closing tag with the next step's and slide the range onto it. This
 * one takes the tag piece by piece (`prose-tag-parts.ts`): a piece that is
 * certainly the same (`prose-pair.ts`) stays, and any other is taken out and
 * put in whole. Then it checks every range a person could hold on a piece
 * against the result; a tag that cannot pass is replaced instead.
 */
import * as Y from 'yjs';
import { BLOCK_AUTHOR_ATTR, BLOCK_IDENTITY_ATTRS } from './prose-identity.ts';
import { writeFromFile } from './prose-late-edit.ts';
import { MDX_FLOW_LANGUAGE } from './prose-mdx.ts';
import { type Piece, inBothOnce, pairPieces } from './prose-pair.ts';
import { type Cut, type Part, TooLong, cutText } from './prose-tag-parts.ts';

/** `insert` in place of `from`..`to` of the old text. */
export interface TextHunk {
  from: number;
  to: number;
  insert: string;
}

/** A tag longer than this is replaced: the server has one thread. */
const LONGEST = 500_000;
/** One that changed in more places is too: each is found by a walk. */
const MOST_HUNKS = 500;
/** How often a piece whose range would move may be given up for the rest. */
const TRIES = 8;

/** One tag's old and new text, compared with `lost` pieces given up. */
class Comparison {
  readonly hunks: TextHunk[] = [];
  /** The pieces that stayed as they were, and those that went. */
  readonly kept: Part[] = [];
  readonly gone: Part[] = [];
  /** Old and new insides of what holds other pieces and stayed. */
  readonly opened: Array<[Cut, Cut]> = [];

  constructor(
    private readonly was: string,
    private readonly now: string,
    private readonly once: ReadonlySet<string>,
    private readonly lost: ReadonlySet<number>,
  ) {}

  /** The pieces of one stretch. */
  stretch(a: Cut, b: Cut): void {
    this.opened.push([a, b]);
    let [i, j, from, start] = [0, 0, a.from, b.from];
    const pairs = pairPieces(a.parts, b.parts, this.once);
    for (const [p, q] of [...pairs, [a.parts.length, b.parts.length] as const]) {
      const [x, y] = [a.parts[p], b.parts[q]];
      if (x && this.lost.has(x.from)) continue;
      const insert = this.now.slice(start, y?.from ?? b.to);
      if (p > i || q > j) this.whole(a.parts, i, p, { from, to: x?.from ?? a.to, insert });
      if (!x || !y) break;
      this.part(x, y);
      [i, j, from, start] = [p + 1, q + 1, x.to, y.to];
    }
  }

  /** Take pieces `i` to `p` out and put `hunk.insert` in. What is put right
   *  before a piece is inside a range on it, so where the whitespace allows
   *  the same change is made one character earlier. */
  private whole(parts: readonly Part[], i: number, p: number, hunk: TextHunk): void {
    this.gone.push(...parts.slice(i, p));
    const s = this.was;
    let { from, to, insert } = hunk;
    // Only for what is put in: what is typed late in words that are only taken
    // out is told by the character after them, which has to go too.
    const last = insert.at(-1);
    const alike = last !== undefined && /\s/.test(last) && (to === from || s[to - 1] === last);
    const [before, out] = [parts[i - 1], parts[p - 1]];
    // The character that ends a range on words taken out has to go with them.
    if (alike && (p === i || !out?.leaf || /\s\s$/.test(s.slice(from, to)))) {
      const room = (before?.end ?? from) + (before?.leaf ? 1 : 0);
      if (from > room && s[from - 1] === last && (this.hunks.at(-1)?.to ?? 0) < from) {
        [from, to] = [from - 1, to - 1];
        insert = last + insert.slice(0, -1);
      } else if (to > from) {
        [to, insert] = [to - 1, insert.slice(0, -1)];
      }
    }
    this.hunks.push({ from, to, insert });
  }

  /** Two parts that are one piece. */
  private part(x: Part, y: Part): void {
    if (x.key !== y.key) {
      for (const [k, a] of x.inside.entries()) this.stretch(a, y.inside[k] as Cut);
    } else this.kept.push(x);
    this.between([x.end, x.to], [y.end, y.to]);
  }

  /** The whitespace after a piece. */
  private between(a: [number, number], b: [number, number]): void {
    const [x, y] = [this.was.slice(...a), this.now.slice(...b)];
    if (x === y) return;
    let head = 0;
    while (head < x.length && head < y.length && x[head] === y[head]) head++;
    let tail = 0;
    while (tail < Math.min(x.length, y.length) - head && x.at(-1 - tail) === y.at(-1 - tail))
      tail++;
    const insert = y.slice(head, y.length - tail);
    this.hunks.push({ from: a[0] + head, to: a[1] - tail, insert });
  }
}

/** Where a range on `from`..`to` of the old text is in the new one, held as a
 *  component holds it; null when it is empty because its words went. */
function rangeAfter(
  hunks: readonly TextHunk[],
  from: number,
  to: number,
): { from: number; to: number } | null {
  let shift = 0;
  let start: number | undefined;
  let end: number | undefined;
  let [startLost, endLost] = [false, false];
  for (const h of hunks) {
    // Text put in where text went lands after it, so both ends that were in
    // what went stand before what came.
    if (start === undefined && h.to >= from) {
      startLost = h.from < from;
      start = (startLost ? h.from : from) + shift;
    }
    if (end === undefined && h.to > to) {
      endLost = h.from <= to;
      end = (endLost ? h.from : to) + shift;
    }
    if (h.from === h.to && h.from === to && end === undefined) {
      end = to + shift + h.insert.length;
    }
    shift += h.insert.length - (h.to - h.from);
  }
  start ??= from + shift;
  end ??= to + shift;
  return end <= start && (startLost || endLost) ? null : { from: start, to: Math.max(start, end) };
}

/** `text` with `hunks` applied; they are in order and do not overlap. */
export function applyHunks(text: string, hunks: readonly TextHunk[]): string {
  let out = '';
  let at = 0;
  for (const h of hunks) {
    out += text.slice(at, h.from) + h.insert;
    at = h.to;
  }
  return out + text.slice(at);
}

/** Every leaf in `parts`, however deep. */
const leavesOf = (parts: readonly Part[]): Part[] =>
  parts.flatMap((p) => (p.leaf ? [p] : p.inside.flatMap((c) => leavesOf(c.parts))));

/** The pieces that stayed whose range would not cover just their words, or
 *  null when a range on what went, or on all of a tag's children, would cover
 *  words it was not made on. */
function moved(was: string, now: string, c: Comparison): number[] | null {
  const read = (from: number, to: number) => {
    const at = rangeAfter(c.hunks, from, to);
    return at && now.slice(at.from, at.to);
  };
  for (const { leaf } of leavesOf(c.gone)) {
    if (leaf && leaf.to > leaf.from && read(leaf.from, leaf.to) !== null) return null;
  }
  for (const part of c.gone) {
    for (const k of part.inside) if (k.to > k.from && read(k.from, k.to) !== null) return null;
  }
  for (const [a, b] of c.opened) {
    if (a.as === 'open' || a.to === a.from || a.from === 0) continue;
    if (read(a.from, a.to) !== now.slice(b.from, b.to)) return null;
  }
  return c.kept
    .filter(({ leaf }) => leaf && read(leaf.from, leaf.to) !== was.slice(leaf.from, leaf.to))
    .map((p) => p.from);
}

/** The hunks, in order, that turn the tag `was` into the tag `now`; null when
 *  it cannot be told what changed, so the tag has to be replaced. */
export function tagHunks(was: string, now: string): TextHunk[] | null {
  if (Math.max(was.length, now.length) > LONGEST) return null;
  let cuts: [Cut, Cut];
  try {
    cuts = [cutText(was), cutText(now)];
  } catch (err) {
    if (err instanceof TooLong) return null;
    throw err;
  }
  const [a, b] = cuts;
  const only = ({ parts }: Cut) => parts.filter((p) => p.name !== 'space');
  const [x, y] = [only(a), only(b)];
  if (x.length !== 1 || y.length !== 1 || x[0]?.name !== y[0]?.name) return null;
  const once = inBothOnce(wordsOf(a), wordsOf(b));
  const lost = new Set<number>();
  for (let n = 0; n < TRIES; n++) {
    const c = new Comparison(was, now, once, lost);
    c.stretch(a, b);
    if (c.hunks.length > MOST_HUNKS) return null;
    // Nothing in it is certain, so neither is the tag.
    if (c.hunks[0]?.from === 0 || applyHunks(was, c.hunks) !== now) return null;
    const bad = moved(was, now, c);
    if (bad === null) return null;
    if (bad.length === 0) return c.hunks;
    for (const at of bad) lost.add(at);
  }
  return null;
}

/** The runs of words a tag is told by. */
const wordsOf = (cut: Cut): string[] => cut.parts.flatMap((p) => p.words);

/** The Y.XmlText holding a block's source, or null for a block that is not one
 *  MDX tag, or that holds a pending suggestion. */
function tagText(block: Y.XmlElement | Y.XmlText): Y.XmlText | null {
  if (!(block instanceof Y.XmlElement) || block.nodeName !== 'codeBlock') return null;
  if (block.getAttribute('language') !== MDX_FLOW_LANGUAGE || block.length !== 1) return null;
  const text = block.get(0);
  if (!(text instanceof Y.XmlText)) return null;
  const [run, ...more] = text.toDelta() as Array<{ insert?: unknown; attributes?: object }>;
  const plain = typeof run?.insert === 'string' && more.length === 0;
  if (!plain || Object.keys(run.attributes ?? {}).length > 0) return null;
  return /^\s*<[A-Za-z]/.test(run.insert as string) ? text : null;
}

/** A top-level block as a piece of its doc: only an MDX tag has a name. */
export function blockPiece(block: Y.XmlElement | Y.XmlText, key: string): Piece {
  const other = { key, name: null, words: [] };
  const text = tagText(block)?.toString();
  if (text === undefined || text.length > LONGEST) return other;
  let tag: Part | undefined;
  try {
    tag = cutText(text).parts.find((p) => p.name !== 'space');
  } catch (err) {
    if (!(err instanceof TooLong)) throw err;
  }
  if (!tag) return other;
  const attrs = { ...(block as Y.XmlElement).getAttributes() } as Record<string, unknown>;
  for (const name of BLOCK_IDENTITY_ATTRS) delete attrs[name];
  return { key, name: `${tag.name} ${JSON.stringify(attrs)}`, words: tag.words };
}

/** A write to one tag's text. */
export interface TagPatch {
  text: Y.XmlText;
  write: () => void;
}

/** The write that makes the tag in `was` read as the tag in `now`, keeping its
 *  element and its id, or null when it has to be replaced. */
export function tagPatch(
  was: Y.XmlElement | Y.XmlText,
  now: Y.XmlElement | Y.XmlText,
): TagPatch | null {
  const text = tagText(was);
  const next = tagText(now);
  if (!text || !next) return null;
  const before = text.toString();
  if (before.length !== text.length) return null;
  const hunks = tagHunks(before, next.toString());
  if (!hunks) return null;
  const write = () => {
    // Last first, so the offsets of the ones before it still hold.
    for (const { from, to, insert } of [...hunks].reverse()) writeFromFile(text, from, to, insert);
    // Whoever wrote the file, it was not the agent that wrote the block.
    (was as Y.XmlElement).removeAttribute(BLOCK_AUTHOR_ATTR);
  };
  return { text, write };
}
