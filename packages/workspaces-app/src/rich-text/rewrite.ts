/**
 * An editor's blocks written back over the source they came from.
 *
 * Only a block that changed is written, and inside it only the characters
 * that did: the old and new markdown are compared, and each difference is
 * carried to the source through a letter-by-letter match between the markdown
 * core writes and the markdown the author wrote. The result is read again
 * before it is used. If it does not read back as what the editor shows, the
 * next way is tried: escaping what a person typed, then writing the block
 * whole. When no way reads back exactly, nothing is written.
 */
import type { Node as PMNode } from '@tiptap/pm/model';
import { type Located, applyChanges, changesBetween, matchRuns } from './diff.ts';
import type { ParsedSource, SourceBlock, SourceGrammar, WrittenBlock } from './source-blocks.ts';
import { SEP, type SourceMode, type Spelling, literalOf, spell } from './source-codec.ts';

/** What stands beside the range on its first and last lines. */
export interface Surroundings {
  /** The range starts after other characters on its line. */
  midStart: boolean;
  midEnd: boolean;
  /** Those characters are a tag's, so a second paragraph needs lines of its own. */
  tagged: boolean;
  /** The spaces that the range's first line starts with, before the range. */
  indent: string;
}

/** The new source, or why nothing is written, in words for the person editing. */
export type Rewritten = { ok: true; parsed: ParsedSource } | { ok: false; why: string };

interface Region {
  old: SourceBlock[];
  next: WrittenBlock[];
  before: SourceBlock | undefined;
  after: SourceBlock | undefined;
}

interface Way extends Spelling {
  whole: boolean;
}

const sameBlock = (x: WrittenBlock, y: WrittenBlock) => x.written === y.written;

export const sameBlocks = (a: readonly WrittenBlock[], b: readonly WrittenBlock[]): boolean =>
  a.length === b.length && a.every((x, i) => sameBlock(x, b[i] as WrittenBlock));

export function rewrite(
  grammar: SourceGrammar,
  was: ParsedSource,
  next: WrittenBlock[],
  around: Surroundings,
): Rewritten {
  const base = {
    mode: grammar.mode,
    eol: /\r\n/.test(was.source) ? '\r\n' : '\n',
    indent: grammar.mode === 'comment' ? grammar.indent : was.masked.indent,
  };
  const regions = regionsOf(was.blocks, next);
  const why = refusal(regions, grammar.mode);
  if (why) return { ok: false, why };
  // Core writes emphasis with `*`; an author who used `_` here keeps it.
  const marks = underscores(was, regions) ? (['_', '*'] as const) : (['*'] as const);
  for (const [whole, emphasis] of [false, true].flatMap((w) => marks.map((m) => [w, m] as const))) {
    for (const escape of [false, true]) {
      const way = { ...base, whole, emphasis, escape };
      const text = compose(grammar, was, regions, next, around, way);
      let parsed: ParsedSource;
      try {
        parsed = grammar.parse(text, around.indent);
      } catch {
        continue;
      }
      if (sameBlocks(parsed.blocks, next)) return { ok: true, parsed };
    }
  }
  return { ok: false, why: 'This change cannot be stored in the source.' };
}

/** Whether the author writes emphasis with `_`: in the blocks being changed,
 *  or anywhere when those hold none. */
function underscores(was: ParsedSource, regions: Region[]): boolean {
  const old = regions.flatMap((r) => r.old.map((b) => was.source.slice(b.from, b.to))).join('\n');
  const under = /(?:^|[^\\\w])_(?=\S)/;
  return under.test(old) || (!/(?:^|[^\\*])\*(?=[^\s*])/.test(old) && under.test(was.source));
}

const holds = (blocks: readonly WrittenBlock[], test: (node: PMNode) => boolean): boolean =>
  blocks.some(({ node }) => {
    let found = test(node);
    node.descendants((n) => {
      found ||= test(n);
      return !found;
    });
    return found;
  });

/** What has no spelling that would survive: a fence inside a code block ends
 *  it, and the board builds a component as JSX, which refuses a quote's `>`. */
function refusal(regions: Region[], mode: SourceMode): string | null {
  const fence = (n: PMNode) => n.type.spec.code === true && /^\s*```/m.test(n.textContent);
  const quote = (n: PMNode) => n.type.name === 'blockquote';
  for (const { old, next } of regions) {
    if (holds(next, fence)) return 'A code block cannot hold a line that starts with ```.';
    if (mode === 'text' && holds(next, quote) && !holds(old, quote)) {
      return 'A component’s text cannot hold a quote block.';
    }
  }
  return null;
}

function regionsOf(old: SourceBlock[], next: WrittenBlock[]): Region[] {
  const out: Region[] = [];
  let a = 0;
  let b = 0;
  const end = { a: old.length, b: next.length, n: 0 };
  for (const run of [...matchRuns<WrittenBlock>(old, next, sameBlock), end]) {
    if (run.a > a || run.b > b) {
      out.push({
        old: old.slice(a, run.a),
        next: next.slice(b, run.b),
        before: old[a - 1],
        after: old[run.a],
      });
    }
    a = run.a + run.n;
    b = run.b + run.n;
  }
  return out;
}

const joined = (blocks: readonly WrittenBlock[]) => blocks.map((b) => b.written).join(SEP);

function compose(
  grammar: SourceGrammar,
  was: ParsedSource,
  regions: Region[],
  next: WrittenBlock[],
  around: Surroundings,
  way: Way,
): string {
  const s = was.source;
  const comment = way.mode === 'comment';
  const gap = (comment ? '' : way.eol) + way.eol + way.indent;
  /** Whether the source between two blocks already keeps them apart. */
  const parts = (between: string) =>
    between.trim() === '' && between.split('\n').length > (comment ? 1 : 2);
  let out = '';
  let at = 0;
  const keepTo = (to: number) => {
    out += s.slice(at, Math.max(at, to));
    at = Math.max(at, to);
  };
  for (const { old, next: neu, before, after } of regions) {
    const first = old[0];
    const last = old[old.length - 1];
    if (first && last) {
      if (neu.length > 0) {
        keepTo(first.from);
        out += way.whole ? spellAll(neu, grammar, way) : patched(grammar, was, old, neu, way);
        at = last.to;
      } else if (before && after) {
        const lead = s.slice(before.to, first.from);
        const tail = s.slice(last.to, after.from);
        keepTo(before.to);
        out += parts(tail) ? tail : parts(lead) ? lead : gap;
        at = after.from;
      } else {
        keepTo(before ? before.to : first.from);
        at = after ? after.from : last.to;
      }
      continue;
    }
    const text = spellAll(neu, grammar, way);
    if (before && after) {
      const between = s.slice(before.to, after.from);
      keepTo(before.to);
      out += gap + text + (parts(between) ? between : gap);
      at = after.from;
    } else if (before) {
      keepTo(before.to);
      out += gap + text;
      // Anything left here is an empty heading, which this block replaces.
      if (s.slice(at).trim() !== '') at = s.trimEnd().length;
    } else if (after) {
      keepTo(after.from);
      out += text + gap;
    } else {
      return padded(intoEmpty(s, text, way.eol), was, next, around, way);
    }
  }
  return padded(out + s.slice(at), was, next, around, way);
}

/** The first words of a range that held none, on a line of their own when
 *  the range has lines to spare. */
function intoEmpty(s: string, text: string, eol: string): string {
  if (s.trim() !== '') {
    const from = s.length - s.trimStart().length;
    return s.slice(0, from) + text + s.slice(s.trimEnd().length);
  }
  const lines = s.split('\n').length - 1;
  if (lines === 0) return s + text;
  let cut = 0;
  for (let n = 0; n < Math.ceil(lines / 2); n++) cut = s.indexOf('\n', cut) + 1;
  return s.slice(0, cut) + text + (lines === 1 ? eol : '') + s.slice(cut);
}

/** A heading or a list cannot share its line with what stands beside the
 *  range, so one that has just become the first or last block gets its own. */
function padded(
  text: string,
  was: ParsedSource,
  next: WrittenBlock[],
  around: Surroundings,
  way: Way,
): string {
  let out = text;
  if (way.mode === 'comment') {
    // Nothing in the text may close the comment that holds it.
    return out.replace(/\*\//g, '*\\/');
  }
  const blank = way.eol + way.eol;
  const needs = (now: WrittenBlock | undefined, old: WrittenBlock | undefined) =>
    now !== undefined &&
    ((!now.paragraph && (old?.paragraph ?? true)) ||
      (around.tagged && next.length > 1 && was.blocks.length < 2));
  if (around.midStart && needs(next[0], was.blocks[0]) && !/^\s*\n/.test(out)) {
    out = blank + way.indent + out;
  }
  if (around.midEnd && needs(next.at(-1), was.blocks.at(-1)) && !/\n\s*$/.test(out)) out += blank;
  return out;
}

function spellAll(blocks: readonly WrittenBlock[], grammar: SourceGrammar, way: Way): string {
  const text = joined(blocks);
  return spell(text, 0, text.length, grammar.chips, way);
}

/** The source of `old` with only the characters that changed rewritten. */
function patched(
  grammar: SourceGrammar,
  was: ParsedSource,
  old: SourceBlock[],
  next: WrittenBlock[],
  way: Way,
): string {
  const before = joined(old);
  const after = joined(next);
  const at: number[] = [];
  const end: number[] = [];
  old.forEach((b, k) => {
    const prev = old[k - 1];
    if (prev) {
      at.push(prev.to);
      end.push(b.from);
    }
    alignBlock(was, b, at, end);
  });
  const start = old[0]?.from ?? 0;
  const stop = old[old.length - 1]?.to ?? start;
  let floor = start;
  const changes = changesBetween(before, after).map((change) => {
    const c = way.mode === 'comment' ? change : withRawNeighbours(change, before, after);
    const from = Math.max(
      floor,
      c.from < c.to ? (at[c.from] ?? stop) : c.from > 0 ? (end[c.from - 1] ?? stop) : start,
    );
    const to = c.from < c.to ? Math.max(from, end[c.to - 1] ?? stop) : from;
    floor = to;
    const bullet = (p: number) => bulletNear(p, c, before, after, (n) => was.source[at[n] ?? -1]);
    const insert = spell(after, c.at, c.at + c.insert.length, grammar.chips, { ...way, bullet });
    return { from: from - start, to: to - start, insert };
  });
  return applyChanges(was.source.slice(start, stop), changes);
}

/** The marker the author gave the nearest item as deep as the one `after`
 *  has at `p`: a list that changes marker is two lists. */
function bulletNear(
  p: number,
  change: Located,
  before: string,
  after: string,
  authored: (n: number) => string | undefined,
): string {
  const line = Math.max(after.lastIndexOf('\n', p - 1), after.lastIndexOf(SEP, p - 1)) + 1;
  let near = -1;
  for (const m of before.matchAll(/(?<=^|[\n\ue8ff])( *)- /g)) {
    if (m[1] !== after.slice(line, p)) continue;
    const at = m.index + m[1].length;
    if (near < 0 || Math.abs(at - change.from) < Math.abs(near - change.from)) near = at;
  }
  return near >= 0 && authored(near) === '*' ? '*' : '-';
}

const isRaw = (ch: string | undefined) => /[<>{}]/.test(literalOf(ch ?? '') ?? '');

/** `change` with any `<`, `>`, `{` or `}` touching it, which the author may
 *  have left unescaped and which may open a tag beside new letters. */
function withRawNeighbours(change: Located, before: string, after: string): Located {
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

/** Letters the author may have written another way: `_` for `*`, and a line
 *  break for a space. */
function fold(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    const lit = literalOf(ch) ?? ch;
    out += lit === '_' ? '*' : lit === '\n' || lit === '\t' ? ' ' : lit;
  }
  return out;
}

/** Append, for each character of `block.written`, the source it came from. */
function alignBlock(was: ParsedSource, block: SourceBlock, at: number[], end: number[]): void {
  const { masked } = was;
  const w = fold(block.written);
  const m = fold(masked.text.slice(block.maskFrom, block.maskTo));
  const srcAt = (i: number) => masked.at[block.maskFrom + i] ?? block.to;
  const srcEnd = (i: number) => (i < 0 ? block.from : (masked.end[block.maskFrom + i] ?? block.to));
  let x = 0;
  let y = 0;
  for (const run of [...matchRuns(w, m), { a: w.length, b: m.length, n: 0 }]) {
    const paired = run.a - x === run.b - y;
    for (let i = x; i < run.a; i++) {
      if (paired) {
        at.push(srcAt(y + i - x));
        end.push(srcEnd(y + i - x));
      } else {
        // Written another way: the first character stands for all of it.
        at.push(i === x && run.b > y ? srcAt(y) : srcEnd(run.b - 1));
        end.push(srcEnd(run.b - 1));
      }
    }
    for (let i = 0; i < run.n; i++) {
      at.push(srcAt(run.b + i));
      end.push(srcEnd(run.b + i));
    }
    x = run.a + run.n;
    y = run.b + run.n;
  }
}
