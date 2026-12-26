/**
 * What stands beside an edit and must go along with it: a bare bracket, a mark
 * the edit leaves at the start of a line, an `&` it makes an entity, and how the author writes the list
 * the edit adds to.
 */
import { type Located, applyChanges } from './diff.ts';
import { readsAsEntity } from './entities.ts';
import type { ParsedSource, SourceBlock, WrittenBlock } from './source-blocks.ts';
import { type Chips, SEP, literal, literalOf, plain } from './source-codec.ts';
import { openers } from './spell.ts';

const isRaw = (ch: string | undefined) => /[<>{}]/.test(literalOf(ch ?? '') ?? '');

/** `change` with any `<`, `>`, `{` or `}` touching it, which the author may
 *  have left unescaped and which may open a tag beside new letters. */
export function withRawNeighbours(change: Located, before: string, after: string): Located {
  let { from, to, at, insert } = change;
  while (from > 0 && at > 0 && isRaw(before[from - 1])) {
    from--;
    at--;
    insert = (after[at] ?? '') + insert;
  }
  // One on the far side of a space or a new line reads as it did.
  const apart = /^\s?$/.test(after[at + insert.length - 1] ?? '');
  while (!apart && to < before.length && isRaw(before[to])) insert += before[to++];
  return { from, to, at, insert };
}

/** Where the character at `p` of the new text stood in the old one, or null
 *  for one that `edits` put in. */
function cameFrom(p: number, edits: Located[]): number | null {
  let shift = 0;
  for (const e of edits) {
    const end = e.at + e.insert.length;
    if (p < e.at) break;
    if (p < end) return null;
    shift = e.to - end;
  }
  return p + shift;
}

/** Each `&` of the old text that `edits` make the start of an entity by
 *  changing the letters after it. */
export function newEntities(
  before: string,
  after: string,
  edits: Located[],
  chips: Chips,
): number[] {
  const amp = literal('&');
  const reads = (s: string, p: number) => readsAsEntity(plain(s.slice(p, p + 40), chips), 0);
  const out: number[] = [];
  for (let p = after.indexOf(amp); p >= 0; p = after.indexOf(amp, p + 1)) {
    const was = cameFrom(p, edits);
    if (was !== null && reads(after, p) && !reads(before, was)) out.push(was);
  }
  return out;
}

/** The marks `edits` bring to where MDX reads one: their places in the new
 *  text, and for those that were already in the block, in the old one too.
 *  `breaks` says a space of the old text is a line break in the source. */
export function newOpeners(
  before: string,
  edits: Located[],
  breaks: (n: number) => boolean,
): { now: Set<number>; kept: { was: number; now: number }[] } {
  const lines = before.replace(/ /g, (space, n: number) => (breaks(n) ? '\n' : space));
  const old = openers(lines);
  const now = new Set<number>();
  const kept: { was: number; now: number }[] = [];
  for (const p of openers(applyChanges(lines, edits))) {
    const was = cameFrom(p, edits);
    if (was !== null && old.has(was)) continue;
    now.add(p);
    if (was !== null) kept.push({ was, now: p });
  }
  return { now, kept };
}

/** How the author writes the item nearest to the one `after` has on the line
 *  at `p`, as deep or, failing that, less deep. A list that changes its marker
 *  is two lists, and one that changes its indentation is another level. */
export function itemNear(
  p: number,
  change: Located,
  before: string,
  after: string,
  was: ParsedSource,
  sourceOf: (n: number) => number | undefined,
): { lead: string; bullet: string } | null {
  const line = Math.max(after.lastIndexOf('\n', p - 1), after.lastIndexOf(SEP, p - 1)) + 1;
  const depth = /^ */.exec(after.slice(line, line + 80))?.[0].length ?? 0;
  let near: { at: number; depth: number } | null = null;
  for (const m of before.matchAll(/(?<=^|[\n\ue8ff])( *)(?:-|\d+\.) /g)) {
    const own = m[1]?.length ?? 0;
    const at = m.index + own;
    if (own > depth || (near && own < near.depth)) continue;
    const closer = near && Math.abs(at - change.from) >= Math.abs(near.at - change.from);
    if (!near || own > near.depth || !closer) near = { at, depth: own };
  }
  let marker = near ? sourceOf(near.at) : undefined;
  if (!near || marker === undefined) return null;
  const s = was.source;
  while (s[marker] === ' ' || s[marker] === '\t') marker++;
  const spaces = s.slice(s.lastIndexOf('\n', marker - 1) + 1, marker);
  const { indent } = was.masked;
  const lead =
    spaces.trim() === '' && spaces.startsWith(indent)
      ? spaces.slice(indent.length)
      : ' '.repeat(near.depth);
  return {
    lead: lead + ' '.repeat(depth - near.depth),
    bullet: near.depth === depth && s[marker] === '*' ? '*' : '-',
  };
}

const isList = (b: WrittenBlock) => /^(?:bullet|ordered)List$/.test(b.node.type.name);

/** `text` with each line that is not inside a code fence changed by `fn`. */
function outsideFences(text: string, fn: (line: string) => string): string {
  let fence = '';
  const lines = text.split('\n').map((line) => {
    if (fence !== '') {
      const end = line.trim();
      if (end.startsWith(fence) && /^(`+|~+)$/.test(end)) fence = '';
      return line;
    }
    fence = /^[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+)*(`{3,}(?=[^`]*$)|~{3,})/.exec(line)?.[1] ?? '';
    return fn(line);
  });
  return lines.join('\n');
}

/** The number an author gives every item of a list, as in 1, 1, 1; null when
 *  no list of `blocks`, which are in `source`, has two items that show it. */
export function oneNumber(blocks: readonly SourceBlock[], source: string): string | null {
  const numbers = new Set<string>();
  let shown = false;
  for (const b of blocks.filter(isList)) {
    // The spaces before the block belong to its first line.
    const line = source.lastIndexOf('\n', b.from - 1) + 1;
    const from = source.slice(line, b.from).trim() === '' ? line : b.from;
    /** How deep the numbered lists are that the line read last is in. */
    let lists: number[] = [];
    outsideFences(source.slice(from, b.to), (text) => {
      const item = /^([ \t]*)(?:[-*+]|(\d+)[.)])[ \t]/.exec(text);
      if (!item) return text;
      const depth = item[1]?.length ?? 0;
      const number = item[2];
      const again = number !== undefined && lists.includes(depth);
      lists = lists.filter((d) => d < depth);
      if (number !== undefined) {
        numbers.add(number);
        lists.push(depth);
        shown ||= again;
      }
      return text;
    });
  }
  return shown && numbers.size === 1 ? ([...numbers][0] as string) : null;
}

export const numbered = <B extends WrittenBlock>(blocks: B[], number: string | null): B[] =>
  number === null
    ? blocks
    : blocks.map((b) => {
        if (!isList(b)) return b;
        const own = (line: string) => line.replace(/^( *)\d+(?=\. )/, (_all, s) => s + number);
        return { ...b, written: outsideFences(b.written, own) };
      });
