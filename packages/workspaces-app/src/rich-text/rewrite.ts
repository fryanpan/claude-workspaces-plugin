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
import { alignBlock } from './align.ts';
import { type Change, type Located, applyChanges, changesBetween, matchRuns } from './diff.ts';
import {
  type ParsedSource,
  type SourceBlock,
  type SourceGrammar,
  type WrittenBlock,
  fitsCell,
} from './source-blocks.ts';
import { SEP, type SourceMode, literalOf, plain } from './source-codec.ts';
import { type Spelling, code, leadTo, spell } from './spell.ts';

/** What stands beside the range on its first and last lines. */
export interface Surroundings {
  /** The range starts after other characters on its line. */
  midStart: boolean;
  midEnd: boolean;
  /** Those characters are a tag's, so a second paragraph needs lines of its own. */
  tagged: boolean;
  /** The spaces that the range's first line starts with, before the range. */
  indent: string;
  /** The line break the whole source uses. */
  eol: string;
  /** A `*` stands just before the range, and with a `/` would end a comment. */
  star: boolean;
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

const sameBlock = (x: WrittenBlock, y: WrittenBlock) =>
  x.written === y.written && x.node.type === y.node.type;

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
    eol: around.eol,
    indent: grammar.mode === 'comment' ? grammar.indent : was.masked.indent,
  };
  const regions = regionsOf(was.blocks, next);
  const bare = grammar.mode === 'text' ? bareSpans(was) : [];
  const why = refusal(regions, grammar.mode) ?? cutsSpan(regions, bare);
  if (why) return { ok: false, why };
  // Core writes emphasis with `*`; an author who used `_` here keeps it.
  const marks = underscores(was, regions) ? (['_', '*'] as const) : (['*'] as const);
  for (const [whole, emphasis] of [false, true].flatMap((w) => marks.map((m) => [w, m] as const))) {
    for (const escape of [false, true]) {
      const way = { ...base, whole, emphasis, escape };
      const text = compose(grammar, was, regions, next, around, way, bare);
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

/** Bare braces or angle brackets that stand together: an expression's own, or
 *  one run of code's or TeX's, from the first of them to the last. A string in
 *  an expression may hold a brace, so what is between them is not told apart. */
interface Span {
  from: number;
  to: number;
  marks: number[];
}

/** The spans of `was` the editor shows as letters and the board's build
 *  would run. Typing inside one must not add to what runs. */
function bareSpans({ source, masked }: ParsedSource): Span[] {
  const runs: Span[] = masked.code.map((c) => ({ ...c, marks: [] }));
  const spanOf = (marks: number[]): Span => ({
    from: marks[0] ?? 0,
    to: (marks.at(-1) ?? 0) + 1,
    marks,
  });
  const pairs: Span[] = [];
  const open: number[] = [];
  let r = 0;
  for (let m = 0; m < masked.text.length; m++) {
    const ch = masked.text[m] as string;
    const at = masked.at[m] ?? 0;
    if (!/[<>{}]/.test(ch) || source[at] !== ch) continue;
    while (r < runs.length && (runs[r] as Span).to <= at) r++;
    const run = runs[r];
    if (run && at >= run.from) run.marks.push(at);
    else if (ch === '{') open.push(at);
    else if (ch === '}') {
      const from = open.pop();
      const last = pairs.at(-1);
      if (from !== undefined) pairs.push(spanOf([from, at]));
      else if (last) pairs[pairs.length - 1] = spanOf([...last.marks, at]);
    }
  }
  return [...runs.filter((s) => s.marks.length > 0).map((s) => spanOf(s.marks)), ...pairs];
}

/** An expression that opens in one block and closes in another cannot be
 *  escaped without changing both. */
function cutsSpan(regions: Region[], bare: Span[]): string | null {
  for (const { old, before, after } of regions) {
    const from = old[0]?.from ?? before?.to ?? 0;
    const to = old.at(-1)?.to ?? after?.from ?? from;
    if (bare.some((s) => s.from < to && s.to > from && (s.from < from || s.to > to))) {
      return 'This text is inside an expression, which only the source can change.';
    }
  }
  return null;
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
  const equation = (n: PMNode) =>
    n.type.spec.code === true &&
    n.attrs.language === 'math-display' &&
    !/^\$\$[^$]*\n\$\$\s*$/.test(n.textContent);
  for (const { old, next } of regions) {
    if (holds(next, (n) => !fitsCell(n)))
      return 'A table cell holds only words and lists of one level.';
    if (holds(next, equation)) return 'An equation block starts and ends with a line of $$.';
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
  bare: Span[],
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
        out += way.whole ? spellAll(neu, grammar, way) : patched(grammar, was, old, neu, way, bare);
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
    // Words between two blocks are an empty heading: a heading replaces it,
    // and anything else goes before it.
    const heading = neu[0]?.node.type.name === 'heading';
    if (before && after) {
      const between = s.slice(before.to, after.from);
      const keeps = between.trim() === '' ? parts(between) : !heading;
      keepTo(before.to);
      out += gap + text + (keeps ? between : gap);
      at = after.from;
    } else if (before) {
      keepTo(before.to);
      out += gap + text;
      if (heading && s.slice(at).trim() !== '') at = s.trimEnd().length;
    } else if (after) {
      const lead = s.slice(0, after.from);
      if (heading && lead.trim() !== '') {
        out += lead.slice(0, lead.length - lead.trimStart().length);
        at = after.from;
      } else keepTo(after.from);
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
    if (around.star) out = out.replace(/^\//, '\\/');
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
  bare: Span[],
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
  const edits = changesBetween(before, after);
  const changes = edits.map((change, k) => {
    const c =
      way.mode === 'comment'
        ? change
        : withLineStart(
            withRawNeighbours(change, before, after),
            after,
            edits[k + 1]?.from ?? before.length,
            grammar,
          );
    const from = Math.max(
      floor,
      c.from < c.to ? (at[c.from] ?? stop) : c.from > 0 ? (end[c.from - 1] ?? stop) : start,
    );
    const to = c.from < c.to ? Math.max(from, end[c.to - 1] ?? stop) : from;
    floor = to;
    const item = (p: number) => itemNear(p, c, before, after, was, (n) => at[n]);
    // A blank line has none of its neighbours' spaces, so its first words bring them.
    const blank =
      c.insert !== '' &&
      !/^[\n\ue8ff]/.test(c.insert) &&
      before[c.from - 1] === '\n' &&
      before[c.to] === '\n' &&
      was.source[from - 1] === '\n';
    const insert =
      (blank ? way.indent : '') +
      spell(after, c.at, c.at + c.insert.length, grammar.chips, { ...way, item });
    return { from, to, insert };
  });
  const all = [...changes, ...escapedIn(bare, changes, was.source)].sort((x, y) => x.from - y.from);
  return applyChanges(
    was.source.slice(start, stop),
    all.map((c) => ({ from: c.from - start, to: c.to - start, insert: c.insert })),
  );
}

/** The marks of every span one of `changes` is in, as entities, but for those
 *  a change already replaces. */
function escapedIn(bare: Span[], changes: Change[], source: string): Change[] {
  const marks = new Set<number>();
  for (const span of bare) {
    if (changes.some((c) => c.from < span.to && c.to > span.from)) {
      for (const at of span.marks) marks.add(at);
    }
  }
  return [...marks]
    .filter((at) => !changes.some((c) => c.from <= at && at < c.to))
    .map((at) => {
      const ch = source[at] as string;
      const insert = ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : code(ch);
      return { from: at, to: at + 1, insert };
    });
}

/** `change` with the mark it leaves at the start of a line, which MDX would
 *  read there: `+ x` once the words before it are on another line. */
function withLineStart(
  change: Located,
  after: string,
  limit: number,
  grammar: SourceGrammar,
): Located {
  const end = change.at + change.insert.length;
  if (change.insert === '' || leadTo(after, end) !== '') return change;
  const rest = plain(after.slice(end, end + 200), grammar.chips);
  const mark = /^(?:\+|=+|\d+\)|\$\$|~~~|\[[^\]\n]*\]:)/.exec(rest)?.[0].length ?? 0;
  if (mark === 0 || change.to + mark > limit) return change;
  return { ...change, to: change.to + mark, insert: after.slice(change.at, end + mark) };
}

/** How the author writes the item nearest to the one `after` has on the line
 *  at `p`, as deep or, failing that, less deep. A list that changes its marker
 *  is two lists, and one that changes its indentation is another level. */
function itemNear(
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
