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
import { type Cut, type Part, TooLong, cutText, passagesOf } from './prose-tag-parts.ts';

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
/** And one whose walks would pass more runs of typing than this in all. */
const MOST_PASSED = 3_000_000;
/** How often a piece whose range would move may be given up for the rest. */
const TRIES = 8;

/** The old and new insides of a piece that stayed, with the index each old
 *  part that stayed has in the new one. */
interface Stretch {
  a: Cut;
  b: Cut;
  to: ReadonlyMap<number, number>;
}

/** One tag's old and new text, compared with `lost` pieces given up. */
class Comparison {
  readonly hunks: TextHunk[] = [];
  /** The pieces that stayed as they were, and those that went. */
  readonly kept: Part[] = [];
  readonly gone: Part[] = [];
  readonly opened: Stretch[] = [];

  constructor(
    private readonly was: string,
    private readonly now: string,
    private readonly once: ReadonlySet<string>,
    private readonly lost: ReadonlySet<number>,
  ) {}

  /** The pieces of one stretch. */
  stretch(a: Cut, b: Cut): void {
    const pairs = pairPieces(a.parts, b.parts, this.once).filter(
      ([p]) => !this.lost.has(a.parts[p]?.from as number),
    );
    this.opened.push({ a, b, to: new Map(pairs) });
    const ends = new Set(passagesOf(this.was, a).map(([, end]) => end));
    let [i, j, from, start] = [0, 0, a.from, b.from];
    for (const [p, q] of [...pairs, [a.parts.length, b.parts.length] as const]) {
      const [x, y] = [a.parts[p], b.parts[q]];
      const insert = this.now.slice(start, y?.from ?? b.to);
      const hunk = { from, to: x?.from ?? a.to, insert };
      if (p > i || q > j) this.whole(a.parts, i, p, hunk, ends.has(p));
      if (!x || !y) break;
      this.part(x, y);
      [i, j, from, start] = [p + 1, q + 1, x.to, y.to];
    }
  }

  /** Take pieces `i` to `p` out and put `hunk.insert` in. What is put right
   *  before a piece is inside a range on it, so where the whitespace allows
   *  the same change is made one character earlier. The character that ends a
   *  range on what is taken out, at the end of words or of a passage, has to go
   *  with it: such a range is empty then, and what is typed late at its end can
   *  be told from what is typed by somebody who saw the change. */
  private whole(parts: readonly Part[], i: number, p: number, hunk: TextHunk, ends: boolean): void {
    this.gone.push(...parts.slice(i, p));
    const s = this.was;
    let { from, to, insert } = hunk;
    // Only for what is put in: what is typed late in words that are only taken
    // out is told by the character after them, which has to go too.
    const last = insert.at(-1);
    const alike = last !== undefined && /\s/.test(last) && (to === from || s[to - 1] === last);
    const [before, out] = [parts[i - 1], parts[p - 1]];
    const held = p > i && (ends || out?.leaf !== undefined);
    if (held && !/\s/.test(s[to - 1] as string) && /[<{*]/.test(s[to] ?? '')) {
      insert += s[to];
      to++;
    } else if (alike && (!held || /\s\s$/.test(s.slice(from, to)))) {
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

/** `hunks` with those that touch made one, as they would be in the text: what is
 *  put in lands after everything that was taken out there. */
const joined = (hunks: readonly TextHunk[]): TextHunk[] => {
  const out: TextHunk[] = [];
  for (const h of hunks) {
    const last = out.at(-1);
    if (last?.to === h.from) {
      last.to = h.to;
      last.insert += h.insert;
    } else out.push({ ...h });
  }
  return out;
};

/** Where a range on `from`..`to` of the old text is in the new one, held as a
 *  component holds it, by the characters just outside; null when it is empty
 *  because its words went. */
function rangeAfter(
  hunks: readonly TextHunk[],
  from: number,
  to: number,
): { from: number; to: number } | null {
  const holder = (k: number) => {
    let shift = 0;
    for (const h of hunks) {
      if (h.from > k) break;
      if (h.to > k) return { at: h.from + shift, lost: true };
      shift += h.insert.length - (h.to - h.from);
    }
    return { at: k + shift, lost: false };
  };
  const [before, after] = [holder(from - 1), holder(to)];
  const start = before.lost ? before.at : before.at + 1;
  const end = after.at;
  return end <= start && (before.lost || after.lost) ? null : { from: start, to: end };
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

/** The pieces that stayed, whose range or the range of whose passage would not
 *  cover just its words; null when a range on what went, or on all of a tag's
 *  children, would cover words it was not made on. */
function moved(was: string, now: string, c: Comparison, hunks: readonly TextHunk[]) {
  const read = (from: number, to: number) => {
    const at = rangeAfter(hunks, from, to);
    return at && now.slice(at.from, at.to);
  };
  for (const { leaf } of leavesOf(c.gone)) {
    if (leaf && leaf.to > leaf.from && read(leaf.from, leaf.to) !== null) return null;
  }
  for (const part of c.gone) {
    for (const k of part.inside) {
      if (k.as !== 'open' && k.to > k.from && read(k.from, k.to) !== null) return null;
    }
  }
  const out = c.kept
    .filter(({ leaf }) => leaf && read(leaf.from, leaf.to) !== was.slice(leaf.from, leaf.to))
    .map((p) => p.from);
  for (const { a, b, to } of c.opened) {
    if (a.as === 'open' || a.to === a.from) continue;
    if (a.from > 0 && read(a.from, a.to) !== now.slice(b.from, b.to)) return null;
    const next = passagesOf(now, b);
    for (const [i, end] of passagesOf(was, a)) {
      const [p, q] = [to.get(i), to.get(end - 1)];
      const [x, y] = [a.parts[i] as Part, a.parts[end - 1] as Part];
      // It is the same passage while its words are, in one that is no longer.
      const words = was.slice(x.from, y.end);
      const stayed =
        next.some(([from, last]) => from === p && last - 1 === q) &&
        now.slice(b.parts[p as number]?.from, b.parts[q as number]?.end) === words;
      if (read(x.from, y.end) === (stayed ? words : null)) continue;
      const left = a.parts.slice(i, end).filter((_, k) => to.has(i + k));
      if (left.length === 0) return null;
      out.push(...left.map((part) => part.from));
    }
  }
  return out;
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
    const hunks = joined(c.hunks);
    if (hunks.length > MOST_HUNKS) return null;
    // Nothing in it is certain, so neither is the tag.
    if (hunks[0]?.from === 0 || applyHunks(was, hunks) !== now) return null;
    const bad = moved(was, now, c, hunks);
    if (bad === null) return null;
    if (bad.length === 0) return hunks;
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

/** How many pieces Yjs holds `text` in, those deleted counted. */
function runsOf(text: Y.XmlText): number {
  let n = 0;
  for (let item = text._start; item !== null; item = item.right) n++;
  return n;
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
  if (!hunks || hunks.length * runsOf(text) > MOST_PASSED) return null;
  const write = () => {
    // Last first, so the offsets of the ones before it still hold.
    for (const { from, to, insert } of [...hunks].reverse()) writeFromFile(text, from, to, insert);
    // Whoever wrote the file, it was not the agent that wrote the block.
    (was as Y.XmlElement).removeAttribute(BLOCK_AUTHOR_ATTR);
  };
  return { text, write };
}
