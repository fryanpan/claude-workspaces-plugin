/**
 * The changes that turn one MDX tag's source into another's, made so that a
 * range somebody holds in the source still covers the words it was made on.
 *
 * Such a range is held by the characters just outside it, and what a person
 * types goes to where the range is. A diff of letters is free to match one
 * step's closing tag with the next step's and slide the range onto it. This
 * one compares the tag piece by piece instead (`prose-tag-parts.ts`): an
 * element, an attribute, a list item or a paragraph is kept, edited inside,
 * taken out or put in whole (`prose-pair.ts`), and only inside a paired piece
 * are words compared.
 */
import * as Y from 'yjs';
import { lcsKept } from './lcs.ts';
import { BLOCK_AUTHOR_ATTR, BLOCK_IDENTITY_ATTRS } from './prose-identity.ts';
import { MDX_FLOW_LANGUAGE } from './prose-mdx.ts';
import { type Piece, pairPieces } from './prose-pair.ts';
import { type Part, type Stretch, elementAt, partsOf } from './prose-tag-parts.ts';

/** `insert` in place of `from`..`to` of the old text. */
export interface TextHunk {
  from: number;
  to: number;
  insert: string;
}

/** Past this many comparisons the tag is not patched. */
const PIECE_CELLS = 1_000_000;

type Span = Omit<Stretch, 'as'>;

const TOKEN = /[\p{L}\p{N}_]+|[\s\S]/gu;

/** What differs between two stretches that are one piece, in whole words and
 *  single other characters. */
function wordHunks(a: Span, b: Span, out: TextHunk[]): void {
  const read = (x: Span) => x.text.slice(x.from, x.to).match(TOKEN) ?? [];
  const [was, now] = [read(a), read(b)];
  let head = 0;
  while (head < was.length && head < now.length && was[head] === now[head]) head++;
  let tail = 0;
  const room = Math.min(was.length, now.length) - head;
  while (tail < room && was[was.length - 1 - tail] === now[now.length - 1 - tail]) tail++;
  const x = was.slice(head, was.length - tail);
  const y = now.slice(head, now.length - tail);
  const kept =
    x.length * y.length <= PIECE_CELLS
      ? lcsKept(x, y)
      : { keptA: new Set<number>(), keptB: new Set<number>() };
  let at = a.from + was.slice(0, head).join('').length;
  for (let i = 0, j = 0; i < x.length || j < y.length; i++, j++) {
    const from = at;
    let insert = '';
    for (; i < x.length && !kept.keptA.has(i); i++) at += (x[i] as string).length;
    for (; j < y.length && !kept.keptB.has(j); j++) insert += y[j];
    if (at > from || insert !== '') out.push({ from, to: at, insert });
    at += x[i]?.length ?? 0;
  }
}

/** Take the pieces from `i` on out and put `insert` in, so that a range on the
 *  words before or after keeps only those words, and one on words taken out
 *  keeps none. Text put right before a passage is inside a range on it, so
 *  where there is whitespace enough on both sides the same change is made one
 *  character earlier. */
function wholeHunk(s: string, was: readonly Part[], i: number, hunk: TextHunk, out: TextHunk[]) {
  let { from, to, insert } = hunk;
  const last = insert === '' ? s[to - 1] : insert.at(-1);
  const same = last !== undefined && /\s/.test(last) && (to === from || s[to - 1] === last);
  // What stays after the words taken out must not be what ends a range on them.
  if (same && (to === from || /\s\s$/.test(s.slice(from, to)))) {
    const before = was[i - 1];
    const room = !before ? from : before.name === 'words' ? before.end + 1 : before.end;
    if (from > room && s[from - 1] === last && (out.at(-1)?.to ?? 0) < from) {
      [from, to] = [from - 1, to - 1];
      if (insert !== '') insert = last + insert.slice(0, -1);
    } else if (insert !== '' && to > from) {
      [to, insert] = [to - 1, insert.slice(0, -1)];
    }
  }
  out.push({ from, to, insert });
}

/** Compare two stretches part by part. */
function partsHunks(a: Stretch, b: Stretch, out: TextHunk[]): void {
  const [was, now] = [partsOf(a), partsOf(b)];
  let [i, j, from, start] = [0, 0, a.from, b.from];
  let pairs: Array<[number, number]>;
  if (was.length * now.length <= PIECE_CELLS) pairs = pairPieces(was, now, 0.5);
  else {
    // Too many to compare: what is equal at both ends stays.
    pairs = [];
    const room = Math.min(was.length, now.length);
    let head = 0;
    while (head < room && was[head]?.key === now[head]?.key) pairs.push([head, head++]);
    let tail = 0;
    while (tail < room - head && was.at(-1 - tail)?.key === now.at(-1 - tail)?.key) tail++;
    for (let k = tail; k > 0; k--) pairs.push([was.length - k, now.length - k]);
  }
  for (const [p, q] of [...pairs, [was.length, now.length] as const]) {
    const [x, y] = [was[p], now[q]];
    const to = x?.from ?? a.to;
    const insert = b.text.slice(start, y?.from ?? b.to);
    // Whole pieces: what went out and what came in.
    if (p > i || q > j) wholeHunk(a.text, was, i, { from, to, insert }, out);
    if (!x || !y) break;
    partHunks(a.text, x, b.text, y, out);
    [i, j, from, start] = [p + 1, q + 1, x.to, y.to];
  }
}

/** Compare two parts that are one piece. */
function partHunks(was: string, x: Part, now: string, y: Part, out: TextHunk[]): void {
  const [xs, ys] = x.key === y.key ? [[], []] : [x.inside, y.inside];
  let [i, j] = x.key === y.key ? [x.end, y.end] : [x.from, y.from];
  const words = (to: number, end: number) =>
    wordHunks({ text: was, from: i, to }, { text: now, from: j, to: end }, out);
  for (const [k, a] of xs.entries()) {
    const b = ys[k];
    if (!b || ys.length !== xs.length) break;
    words(a.from, b.from);
    partsHunks({ text: was, ...a }, { text: now, ...b }, out);
    [i, j] = [a.to, b.to];
  }
  // The words and what follows them, apart: a blank line put after them is not
  // theirs.
  words(x.end, y.end);
  [i, j] = [x.end, y.end];
  words(x.to, y.to);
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

/** The hunks, in order, that turn the tag `was` into the tag `now`; null when
 *  it cannot be told what changed, so the tag has to be replaced. */
export function tagHunks(was: string, now: string): TextHunk[] | null {
  const [a, b] = [was, now].map((text) => partsOf({ text, from: 0, to: text.length, as: 'prose' }));
  const only = (parts: Part[] | undefined) => {
    const tags = parts?.filter((p) => p.name !== 'space') ?? [];
    return tags.length === 1 && tags[0]?.name?.startsWith('<') ? tags[0] : null;
  };
  const [x, y] = [only(a), only(b)];
  if (!x || !y || x.name !== y.name) return null;
  const out: TextHunk[] = [];
  wordHunks({ text: was, from: 0, to: x.from }, { text: now, from: 0, to: y.from }, out);
  partHunks(was, x, now, y, out);
  // Whatever the comparison did, the result is the file's text or nothing.
  return applyHunks(was, out) === now ? out : null;
}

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
  const text = tagText(block)?.toString();
  if (text === undefined) return { key, name: null, text: '', weight: 1 };
  const at = text.indexOf('<');
  const attrs = { ...(block as Y.XmlElement).getAttributes() } as Record<string, unknown>;
  for (const name of BLOCK_IDENTITY_ATTRS) delete attrs[name];
  // Its name, words and id are the ones it has as a part of a tag.
  const { name, text: words, about, id } = elementAt(text, at, text.trimEnd().length);
  return {
    key,
    name: `${name} ${JSON.stringify(attrs)}`,
    text: words,
    about,
    weight: 1,
    ...(id !== undefined ? { id } : {}),
  };
}

/** The write that makes the tag in `was` read as the tag in `now`, keeping its
 *  element and its id, or null when it has to be replaced. */
export function tagPatch(
  was: Y.XmlElement | Y.XmlText,
  now: Y.XmlElement | Y.XmlText,
): (() => void) | null {
  const text = tagText(was);
  const next = tagText(now);
  if (!text || !next) return null;
  const before = text.toString();
  if (before.length !== text.length) return null;
  const hunks = tagHunks(before, next.toString());
  if (!hunks) return null;
  return () => {
    // Last first, so the offsets of the ones before it still hold.
    for (const { from, to, insert } of hunks.reverse()) {
      if (to > from) text.delete(from, to - from);
      if (insert !== '') text.insert(from, insert);
    }
    // Whoever wrote the file, it was not the agent that wrote the block.
    (was as Y.XmlElement).removeAttribute(BLOCK_AUTHOR_ATTR);
  };
}
