/**
 * The changes that turn one MDX tag's source into another's, made so that a
 * range somebody holds in the source still covers the words it was made on.
 *
 * Such a range is held by the characters just outside it, and what a person
 * types goes to where the range is. A diff of letters is free to match one
 * step's closing tag with the next step's and slide the range onto it. This
 * one compares the tag piece by piece instead: an element, an expression or a
 * paragraph is kept, edited inside, taken out or put in whole
 * (`prose-pair.ts`), and only inside a paired piece are words compared.
 */
import * as Y from 'yjs';
import { lcsKept } from './lcs.ts';
import { componentTagIds } from './mdx-components.ts';
import { BLOCK_AUTHOR_ATTR, BLOCK_IDENTITY_ATTRS } from './prose-identity.ts';
import { MDX_FLOW_LANGUAGE, mdxInlineEnd, scanOpenTag } from './prose-mdx.ts';
import { type Piece, pairPieces } from './prose-pair.ts';

/** `insert` in place of `from`..`to` of the old text. */
export interface TextHunk {
  from: number;
  to: number;
  insert: string;
}

/** Past this many comparisons the tag is not patched. */
const PIECE_CELLS = 1_000_000;

/** A piece of a tag's children, with the whitespace after it. */
interface Part extends Piece {
  from: number;
  to: number;
  /** Where an element's children start and end. */
  inside?: { from: number; to: number };
}

interface Stretch {
  text: string;
  from: number;
  to: number;
}

/** A line that starts something of its own: a list item, a heading, a table
 *  row, a quote, or a `[mark]`. */
const OWN_LINE = /^[ \t]*(?:[-*+]\s|\d+[.)]\s|#{1,6}\s|[|>[]|$)/;

/** The literal `id` of the element whose opening tag is `open`. */
const idOf = (open: string): string | undefined => componentTagIds(open)[0];

const letters = (s: string) => s.replace(/[^\p{L}\p{N}]/gu, '').length;

function elementAt(s: string, from: number, end: number): Omit<Part, 'to' | 'key' | 'weight'> {
  const open = scanOpenTag(s, from);
  const name = /^<([\w$.:-]*)/.exec(s.slice(from, end))?.[1] ?? '';
  const text = s.slice(from, end);
  const id = open ? idOf(s.slice(from, open.end)) : undefined;
  const close = s.lastIndexOf('</', end - 1);
  const holds = open && !open.selfClosing && close >= open.end;
  return {
    name: `<${name}`,
    text,
    from,
    ...(id !== undefined ? { id } : {}),
    ...(holds ? { inside: { from: open.end, to: close } } : {}),
  };
}

function partsOf({ text: s, from, to }: Stretch): Part[] {
  const out: Part[] = [];
  const add = (part: Omit<Part, 'to' | 'key' | 'weight'>, end: number) => {
    let next = end;
    while (next < to && /\s/.test(s[next] as string)) next++;
    const text = s.slice(part.from, end);
    out.push({ ...part, text, key: `${part.name} ${text}`, weight: 1 + letters(text), to: next });
    return next;
  };
  const tagAt = (k: number): number | null => {
    if (s[k] !== '<' && s[k] !== '{') return null;
    const end = mdxInlineEnd(s, k);
    return end !== null && end <= to ? end : null;
  };
  let k = from;
  while (k < to && /\s/.test(s[k] as string)) k++;
  if (k > from) {
    out.push({ name: 'space', text: '', key: 'space', weight: 0.5, from, to: k });
  }
  while (k < to) {
    const end = tagAt(k);
    if (end !== null) {
      k = add(s[k] === '<' ? elementAt(s, k, end) : { name: '{', text: '', from: k }, end);
      continue;
    }
    let stop = k + 1;
    while (stop < to && tagAt(stop) === null) {
      if (s[stop] === '\n') {
        const nl = s.indexOf('\n', stop + 1);
        if (OWN_LINE.test(s.slice(stop + 1, nl < 0 ? to : Math.min(nl, to)))) break;
      }
      stop++;
    }
    // The whitespace after the words is the part's own, but not its words.
    while (/\s/.test(s[stop - 1] as string)) stop--;
    k = add({ name: 'words', text: '', from: k }, stop);
  }
  return out;
}

const TOKEN = /[\p{L}\p{N}_]+|[\s\S]/gu;

/** What differs between two stretches that are one piece, in whole words and
 *  single other characters. */
function wordHunks(a: Stretch, b: Stretch, out: TextHunk[]): void {
  const read = (x: Stretch) => x.text.slice(x.from, x.to).match(TOKEN) ?? [];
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

/** Compare the children of one element. False when there are too many. */
function childHunks(a: Stretch, b: Stretch, out: TextHunk[]): boolean {
  const [was, now] = [partsOf(a), partsOf(b)];
  if (was.length * now.length > PIECE_CELLS) return false;
  let [i, j, from, start] = [0, 0, a.from, b.from];
  for (const [p, q] of [...pairPieces(was, now, 0.5), [was.length, now.length] as const]) {
    const [x, y] = [was[p], now[q]];
    const to = x?.from ?? a.to;
    const insert = b.text.slice(start, y?.from ?? b.to);
    // Whole pieces: what went out and what came in.
    if (p > i || q > j) out.push({ from, to, insert });
    if (!x || !y) break;
    if (!partHunks(a.text, x, b.text, y, out)) return false;
    [i, j, from, start] = [p + 1, q + 1, x.to, y.to];
  }
  return true;
}

/** Compare two parts that are one piece. */
function partHunks(was: string, x: Part, now: string, y: Part, out: TextHunk[]): boolean {
  const words = (a: [number, number], b: [number, number]) =>
    wordHunks({ text: was, from: a[0], to: a[1] }, { text: now, from: b[0], to: b[1] }, out);
  if (x.key === y.key) {
    const [a, b] = [x.from + x.text.length, y.from + y.text.length];
    // A space part is all whitespace; any other's is what follows its words.
    words([a, x.to], [b, y.to]);
    return true;
  }
  if (!x.inside || !y.inside) {
    words([x.from, x.to], [y.from, y.to]);
    return true;
  }
  words([x.from, x.inside.from], [y.from, y.inside.from]);
  if (!childHunks({ text: was, ...x.inside }, { text: now, ...y.inside }, out)) return false;
  words([x.inside.to, x.to], [y.inside.to, y.to]);
  return true;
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
  const [a, b] = [was, now].map((text) => partsOf({ text, from: 0, to: text.length }));
  const only = (parts: Part[] | undefined) => {
    const tags = parts?.filter((p) => p.name !== 'space') ?? [];
    return tags.length === 1 && tags[0]?.name?.startsWith('<') ? tags[0] : null;
  };
  const [x, y] = [only(a), only(b)];
  if (!x || !y || x.name !== y.name) return null;
  const out: TextHunk[] = [];
  const lead = { text: now, from: 0, to: y.from };
  wordHunks({ text: was, from: 0, to: x.from }, lead, out);
  if (!partHunks(was, x, now, y, out)) return null;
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
  const tag = /^<[\w$.:-]*/.exec(text.slice(at))?.[0];
  const open = scanOpenTag(text, at);
  const id = open ? idOf(text.slice(at, open.end)) : undefined;
  return {
    key,
    name: `${tag} ${JSON.stringify(attrs)}`,
    text,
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
