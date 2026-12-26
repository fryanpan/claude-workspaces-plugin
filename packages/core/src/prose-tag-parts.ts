/**
 * An MDX tag's source cut into the pieces a person would name: the elements
 * and passages between its tags, the attributes on one, the items of a list in
 * a comment, the strings in an expression. `prose-patch-tag.ts` keeps each of
 * them, edits inside it, or takes it out whole.
 *
 * What is not cut is compared as one run of words, and there a range on some
 * of the words can slide onto others when they change places. So anything that
 * holds several people's words has to come apart here.
 */
import { componentTagIds } from './mdx-components.ts';
import { mdxInlineEnd, scanOpenTag, skipBraces, skipString } from './prose-mdx.ts';
import type { Piece } from './prose-pair.ts';

/** How a stretch is cut: what stands between tags, the inside of a comment,
 *  an opening tag, or the inside of an expression. */
type Kind = 'prose' | 'comment' | 'open' | 'code';

export interface Stretch {
  text: string;
  from: number;
  to: number;
  as: Kind;
}

type Inside = Omit<Stretch, 'text'>;

/** A piece, with the whitespace after it. */
export interface Part extends Piece {
  from: number;
  /** Where the piece ends and the whitespace after it starts. */
  end: number;
  to: number;
  /** The stretches of it that are cut again, in order. */
  inside: Inside[];
}

type Cut = Omit<Part, 'end' | 'to' | 'key' | 'weight' | 'inside'> & { inside?: Inside[] };

/** A line that starts something of its own: a list item, a heading, a table
 *  row, a quote, or a `[mark]`. */
const OWN_LINE = /^[ \t]*(?:[-*+]\s|\d+[.)]\s|#{1,6}\s|[|>[]|$)/;

const ATTRIBUTE = /[A-Za-z_$][\w$:.-]*/y;

const letters = (s: string) => s.replace(/[^\p{L}\p{N}]/gu, '').length;

/** The literal `id` on an opening tag. A bare number is where a piece stands
 *  in its list, and the next one put above it takes it over. */
function idOf(open: string): string | undefined {
  const id = componentTagIds(open)[0];
  return id !== undefined && /^\d+$/.test(id) ? undefined : id;
}

/** The element at `from`, which ends at `end`. */
export function elementAt(s: string, from: number, end: number): Cut {
  const open = scanOpenTag(s, from);
  const name = /^<[\w$.:-]*/.exec(s.slice(from, end))?.[0] ?? '<';
  const about = s.slice(from, open?.end ?? end);
  const id = open ? idOf(about) : undefined;
  const close = s.lastIndexOf('</', end - 1);
  const holds = open && !open.selfClosing && close >= open.end;
  return {
    // One with children is never one without: what is on the tag is not where
    // its words were.
    name: holds ? name : `${name}/`,
    text: holds ? s.slice(open.end, close) : '',
    about,
    from,
    ...(id !== undefined ? { id } : {}),
    inside: [
      ...(open ? [{ from, to: open.end, as: 'open' as const }] : []),
      ...(holds ? [{ from: open.end, to: close, as: 'prose' as const }] : []),
    ],
  };
}

/** What `{…}` between `from` and `end` holds. */
function insideBraces(s: string, from: number, end: number): Inside {
  const open = /^\{\s*\/\*/.exec(s.slice(from, end))?.[0].length;
  const close = /\*\/\s*\}$/.exec(s.slice(from, end))?.index;
  if (open !== undefined && close !== undefined && s.indexOf('*/', from + open) === from + close) {
    return { from: from + open, to: from + close, as: 'comment' };
  }
  return { from: from + 1, to: end - 1, as: 'code' };
}

/** The `name=value` at `at` on an opening tag, and where it ends. */
function attributeAt(s: string, at: number, to: number): [Cut, number] | null {
  ATTRIBUTE.lastIndex = at;
  const name = ATTRIBUTE.exec(s)?.[0];
  if (name === undefined) return null;
  const cut: Cut = { name: '=', id: name, text: '', from: at };
  const eq = /^\s*=\s*/.exec(s.slice(at + name.length, to))?.[0];
  if (eq === undefined) return [cut, at + name.length];
  const value = at + name.length + eq.length;
  if (!/["'{]/.test(s[value] ?? '')) return null;
  const end = s[value] === '{' ? skipBraces(s, value) : skipString(s, value);
  if (end === null || end > to) return null;
  if (s[value] === '{') cut.inside = [insideBraces(s, value, end)];
  return [{ ...cut, text: s.slice(value, end) }, end];
}

/** The part of its own that starts at `k`, and where it ends, or null for
 *  text that belongs to the run around it. */
function cutAt(s: string, k: number, { as, from, to }: Stretch): [Cut, number] | null {
  if (as === 'comment') return null;
  const ch = s[k] as string;
  if (as === 'open') {
    if (ch !== '{')
      return k > from && /[\s"'}]/.test(s[k - 1] as string) ? attributeAt(s, k, to) : null;
  }
  if (as === 'code' && /["'`]/.test(ch)) {
    const end = skipString(s, k);
    return end !== null && end <= to ? [{ name: ch, text: s.slice(k, end), from: k }, end] : null;
  }
  if (ch !== '<' && (ch !== '{' || as === 'code')) return null;
  const end = mdxInlineEnd(s, k);
  if (end === null || end > to) return null;
  if (ch === '<') return [elementAt(s, k, end), end];
  const inside = insideBraces(s, k, end);
  return [{ name: `{${inside.as}`, text: s.slice(k, end), from: k, inside: [inside] }, end];
}

export function partsOf(stretch: Stretch): Part[] {
  const { text: s, from, to, as } = stretch;
  const out: Part[] = [];
  const add = (cut: Cut, end: number) => {
    let next = end;
    while (next < to && /\s/.test(s[next] as string)) next++;
    const text = s.slice(cut.from, end);
    const key = `${cut.name} ${text}`;
    out.push({ inside: [], ...cut, key, weight: 1 + letters(text), end, to: next });
    return next;
  };
  let k = from;
  while (k < to && /\s/.test(s[k] as string)) k++;
  if (k > from) {
    out.push({
      name: 'space',
      text: '',
      key: 'space',
      weight: 0.5,
      from,
      end: from,
      to: k,
      inside: [],
    });
  }
  while (k < to) {
    const cut = cutAt(s, k, stretch);
    if (cut) {
      k = add(...cut);
      continue;
    }
    let stop = k + 1;
    while (stop < to && cutAt(s, stop, stretch) === null) {
      if (s[stop] === '\n' && (as === 'prose' || as === 'comment')) {
        const nl = s.indexOf('\n', stop + 1);
        if (OWN_LINE.test(s.slice(stop + 1, nl < 0 ? to : Math.min(nl, to)))) break;
      }
      stop++;
    }
    // The whitespace after the words is the part's own, but not its words.
    while (/\s/.test(s[stop - 1] as string)) stop--;
    k = add({ name: 'words', text: s.slice(k, stop), from: k }, stop);
  }
  return out;
}
