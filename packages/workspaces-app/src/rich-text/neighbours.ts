/**
 * What stands beside an edit and must go along with it: a bare bracket, a mark
 * the edit leaves at the start of a line, and how the author writes the list
 * the edit adds to.
 */
import { type Located, applyChanges } from './diff.ts';
import type { ParsedSource, WrittenBlock } from './source-blocks.ts';
import { SEP, literalOf } from './source-codec.ts';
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
    let shift = 0;
    let typed = false;
    for (const e of edits) {
      const end = e.at + e.insert.length;
      if (p < e.at) break;
      typed = p < end;
      if (typed) break;
      shift = e.to - end;
    }
    if (!typed && old.has(p + shift)) continue;
    now.add(p);
    if (!typed) kept.push({ was: p + shift, now: p });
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

/** The number an author gives every item of a list, as in 1, 1, 1; null when
 *  `source` holds no two items that show it. */
export function oneNumber(source: string): string | null {
  const items = [...source.matchAll(/^([ \t]*)(\d+)\. /gm)];
  const number = items[0]?.[2];
  if (number === undefined || items.some((m) => m[2] !== number)) return null;
  const depths = items.map((m) => m[1]);
  return new Set(depths).size < depths.length ? number : null;
}

export const numbered = <B extends WrittenBlock>(blocks: B[], number: string | null): B[] =>
  number === null
    ? blocks
    : blocks.map((b) => ({
        ...b,
        written: b.written.replace(/(?<=^ *)\d+(?=\. )/gm, () => number),
      }));
