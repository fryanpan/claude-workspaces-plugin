/**
 * An MDX tag's source cut into the pieces a person would name: the elements
 * and passages between its tags, the attributes on one, the items of a list in
 * a comment, the strings in an expression. `prose-patch-tag.ts` keeps each of
 * them or takes it out whole, so what one person is typing in has to be a
 * piece of its own here.
 */
import { mdxInlineEnd, scanOpenTag, skipBraces, skipString } from './prose-mdx.ts';
import type { Piece } from './prose-pair.ts';

/** How a stretch is cut: what stands between tags, the inside of a comment,
 *  an opening tag, or the inside of an expression. */
type Kind = 'prose' | 'comment' | 'open' | 'code';

interface Span {
  from: number;
  to: number;
}

/** A stretch of the text and the parts it is made of, in order, end to end. */
export interface Cut extends Span {
  as: Kind;
  parts: Part[];
}

/** A piece, with the whitespace after it. */
export interface Part extends Piece {
  from: number;
  /** Where the piece ends and the whitespace after it starts. */
  end: number;
  to: number;
  /** The one run of words it is, when it is no more than that. */
  leaf?: Span;
  /** What it is made of, when it holds other pieces. */
  inside: Cut[];
}

interface Found {
  name: string;
  end: number;
  leaf?: Span;
  inside?: Array<Span & { as: Kind }>;
}

/** Tags inside tags are read once for each level, and a `<` with no end is
 *  looked for to the end of the text; past this many characters read the tag
 *  is not cut. */
const MOST_READ = 10_000_000;

/** Thrown for a tag that would take too long to cut. */
export class TooLong extends Error {}

/** A line that starts something of its own: a list item, a heading, a table
 *  row, a quote, or a `[mark]`. */
const OWN_LINE = /^[ \t]*(?:[-*+]\s|\d+[.)]\s|#{1,6}\s|[|>[]|$)/;
/** What such a line starts with, which is not its words: a list is numbered
 *  again when an item is put in it. */
const MARK = /(?:[-*+]|\d+[.)]|#{1,6})(?=\s)/y;
const FRAME = /<[\w$.:-]*|\/?>/y;
const ATTRIBUTE = /[A-Za-z_$][\w$:.-]*/y;

const matchAt = (re: RegExp, s: string, at: number): string | undefined => {
  re.lastIndex = at;
  return re.exec(s)?.[0];
};

function elementAt(s: string, from: number, end: number): Found {
  const open = scanOpenTag(s, from);
  const name = matchAt(FRAME, s, from) ?? '<';
  if (!open) return { name, end };
  const close = s.lastIndexOf('</', end - 1);
  const tag = { from, to: open.end, as: 'open' as const };
  // One with children is never one without: a range on the words between its
  // tags has no place in the other.
  if (open.selfClosing || close < open.end) return { name: `${name}/`, end, inside: [tag] };
  return { name, end, inside: [tag, { from: open.end, to: close, as: 'prose' }] };
}

/** What `{…}` between `from` and `end` holds. */
function insideBraces(s: string, from: number, end: number): Span & { as: Kind } {
  const text = s.slice(from, end);
  const open = /^\{\s*\/\*/.exec(text)?.[0].length;
  const close = text.indexOf('*/', open);
  if (open !== undefined && close >= open && /^\s*\}$/.test(text.slice(close + 2))) {
    return { from: from + open, to: from + close, as: 'comment' };
  }
  return { from: from + 1, to: end - 1, as: 'code' };
}

/** The `name=value` at `at` on an opening tag. */
function attributeAt(s: string, at: number, to: number): Found | null {
  const name = matchAt(ATTRIBUTE, s, at);
  if (name === undefined) return null;
  const eq = /^\s*=\s*/.exec(s.slice(at + name.length, to))?.[0];
  if (eq === undefined) return { name: `=${name}`, end: at + name.length };
  const value = at + name.length + eq.length;
  if (!/["'{]/.test(s[value] ?? '')) return null;
  const braces = s[value] === '{';
  const end = braces ? skipBraces(s, value) : skipString(s, value);
  if (end === null || end > to) return null;
  if (braces) return { name: `=${name}`, end, inside: [insideBraces(s, value, end)] };
  return { name: `=${name}`, end, leaf: { from: value + 1, to: end - 1 } };
}

/** The piece that starts at `k` whatever stands around it, or null for text
 *  that belongs to the run it is in. */
function foundAt(s: string, k: number, as: Kind, from: number, to: number): Found | null {
  const ch = s[k] as string;
  if (as === 'open' && ch !== '{') {
    if (k === from || ch === '>' || (ch === '/' && s[k + 1] === '>')) {
      const frame = matchAt(FRAME, s, k);
      return frame === undefined ? null : { name: 'frame', end: k + frame.length };
    }
    return /[\s"'}]/.test(s[k - 1] as string) ? attributeAt(s, k, to) : null;
  }
  if (as === 'comment') return null;
  if (as === 'code' && /["'`]/.test(ch)) {
    const end = skipString(s, k);
    if (end === null || end > to) return null;
    return { name: 'string', end, leaf: { from: k + 1, to: end - 1 } };
  }
  if (ch !== '<' && (ch !== '{' || as === 'code')) return null;
  const end = mdxInlineEnd(s, k);
  if (end === null || end > to) return null;
  if (ch === '<') return elementAt(s, k, end);
  const inside = insideBraces(s, k, end);
  return { name: `{${inside.as}`, end, inside: [inside] };
}

const isSpace = (ch: string | undefined) => ch !== undefined && /\s/.test(ch);

/** Every run of words in `parts`, however deep. */
const wordsIn = (s: string, parts: readonly Part[]): string[] =>
  parts.flatMap((p) => (p.leaf ? [s.slice(p.leaf.from, p.leaf.to)] : [...p.words]));

/**
 * The passages of a stretch that are more than one part, as words with a tag
 * among them: each is a run of `parts`, from an index up to another. A person
 * may be typing in all of it. It ends at a blank line, at a line that starts
 * something of its own, and between two tags on lines of their own.
 */
export function passagesOf(text: string, { as, parts }: Cut): Array<[number, number]> {
  if (as !== 'prose' && as !== 'comment') return [];
  const isWords = (p: Part) => p.name === 'words';
  const out: Array<[number, number]> = [];
  let from = 0;
  for (let i = 1; i <= parts.length; i++) {
    const [a, b] = [parts[i - 1] as Part, parts[i]];
    const space = text.slice(a.end, a.to);
    const one =
      b !== undefined &&
      ![a, b].some((p) => p.name === 'mark' || p.name === 'space') &&
      !/\n\s*\n/.test(space) &&
      !(space.includes('\n') && isWords(a) === isWords(b));
    if (one) continue;
    if (i - from > 1 && parts.slice(from, i).some(isWords)) out.push([from, i]);
    from = i;
  }
  return out;
}

/** `text` between `from` and `to`, cut as `as` says and then further down. */
export function cutText(text: string, from = 0, to = text.length, as: Kind = 'prose'): Cut {
  let read = 0;
  const reading = (size: number) => {
    read += size;
    if (read > MOST_READ) throw new TooLong();
  };
  const cut = (span: Span & { as: Kind }): Cut => {
    reading(span.to - span.from);
    const parts: Part[] = [];
    const add = (at: number, found: Found) => {
      let next = found.end;
      while (next < span.to && isSpace(text[next])) next++;
      const inside = (found.inside ?? []).map(cut);
      // What is on a tag says which one it is only when nothing is in it.
      const words = wordsIn(text, inside.at(-1)?.parts ?? []);
      const { name, end, leaf } = found;
      const key = `${name} ${text.slice(at, end)}`;
      const weak = name === 'mark';
      parts.push({
        name,
        key,
        words,
        weak,
        from: at,
        end,
        to: next,
        inside,
        ...(leaf ? { leaf } : {}),
      });
      return next;
    };
    const find = (k: number) => {
      const found = foundAt(text, k, span.as, span.from, span.to);
      if (/[<{"'`]/.test(text[k] as string)) reading((found?.end ?? text.length) - k);
      return found;
    };
    const lines = span.as === 'prose' || span.as === 'comment';
    let k = span.from;
    while (k < span.to && isSpace(text[k])) k++;
    if (k > span.from) {
      const space = { name: 'space', key: 'space', words: [], inside: [] };
      parts.push({ ...space, from: span.from, end: span.from, to: k });
    }
    let fresh = true;
    while (k < span.to) {
      const mark = lines && fresh ? matchAt(MARK, text, k) : undefined;
      const found = mark === undefined ? find(k) : { name: 'mark', end: k + mark.length };
      if (found) {
        const next = add(k, found);
        fresh = mark === undefined && text.slice(found.end, next).includes('\n');
        k = next;
        continue;
      }
      let stop = k + 1;
      while (stop < span.to && find(stop) === null) {
        if (lines && text[stop] === '\n') {
          const nl = text.indexOf('\n', stop + 1);
          const line = text.slice(stop + 1, nl < 0 ? span.to : Math.min(nl, span.to));
          if (OWN_LINE.test(line)) break;
        }
        stop++;
      }
      // The whitespace after the words is the part's own, but not its words.
      while (isSpace(text[stop - 1])) stop--;
      // What stands between the strings of an expression is not words.
      const leaf = span.as === 'code' ? {} : { leaf: { from: k, to: stop } };
      const next = add(k, { name: 'words', end: stop, ...leaf });
      fresh = text.slice(stop, next).includes('\n');
      k = next;
    }
    return { ...span, parts };
  };
  return cut({ from, to, as });
}

/** The names of what holds the character at `at`, outermost first; null when
 *  that cannot be told. */
export function holdersOf(text: string, at: number): string | null {
  const names: string[] = [];
  try {
    let cut: Cut | undefined = cutText(text);
    while (cut) {
      const { as, parts }: Cut = cut;
      const part = parts.find((p) => at >= p.from && at < p.to);
      cut = part?.inside.find((k) => at >= k.from && at < k.to);
      names.push(cut ? `${as} ${part?.name}` : as);
    }
  } catch (err) {
    if (err instanceof TooLong) return null;
    throw err;
  }
  return names.join(' ');
}

/** Whether `text` reads as one tag with every tag in it closed. */
export function reads(text: string): boolean {
  const half = (cut: Cut): boolean =>
    cut.parts.some((p) => {
      const loose = p.name === 'words' && cut.as === 'prose';
      return loose ? /<[\w/>]/.test(text.slice(p.from, p.end)) : p.inside.some(half);
    });
  try {
    const all = cutText(text);
    return all.parts.filter((p) => p.name !== 'space').length === 1 && !half(all);
  } catch {
    return false;
  }
}
