/**
 * Where a selection belongs once the document under it was brought to a new
 * one. Somebody else's change is known by where it was made in the source, so
 * a caret is held to the source character beside it, moved past that change,
 * and put beside the same character again.
 */
import type { Node as PMNode } from '@tiptap/pm/model';
import { type Selection, TextSelection, type Transaction } from '@tiptap/pm/state';
import { alignBlocks } from './align.ts';
import { CHIP_NODE } from './chip-node.ts';
import { type Change, type Run, mapPos, matchRuns } from './diff.ts';
import type { ParsedSource, SourceBlock, SourceGrammar } from './source-blocks.ts';
import { SEP, encodeCode, encodeText } from './source-codec.ts';

/** A letter at `pos` of the document. `from`..`to` is its source; -1 for a
 *  space the source does not hold. */
interface Letter {
  pos: number;
  from: number;
  to: number;
}

/** A source position beside a letter: after it (-1) or before it (1). `spaces`
 *  is how many letters not in the source stand between it and the caret. */
interface Beside {
  at: number;
  side: -1 | 1;
  spaces: number;
}

/** What a line of a written block starts with. */
const LEAD = /(?:^|\n)\s*(?:(?:[-*>]|\d+\.|#{1,6})(?:\s+|$))*/y;

/** Where the letters a person sees are in a block's written markdown, without
 *  core's own marks. Its words' punctuation is marked, so what is bare is core's. */
function lettersOf({ written, node }: SourceBlock): number[] {
  const out: number[] = [];
  if (node.type.name === 'image') return out;
  if (node.type.spec.code) {
    const fenced = written.startsWith('```');
    const from = fenced ? written.indexOf('\n') + 1 : 0;
    const to = fenced ? written.lastIndexOf('\n') : written.length;
    for (let p = from; p < to; p++) out.push(p);
    return out;
  }
  for (let p = 0; p < written.length; p++) {
    LEAD.lastIndex = p;
    const lead = p === 0 || written[p] === '\n' ? (LEAD.exec(written)?.[0].length ?? 0) : 0;
    if (lead > 0) {
      p += lead - 1;
      continue;
    }
    const ch = written[p] as string;
    const close = ch === '`' || ch === '$' ? written.indexOf(ch, p + 1) : -1;
    if (close > 0) {
      const ticks = ch === '`' ? 1 : 0;
      for (let q = p + ticks; q <= close - ticks; q++) out.push(q);
      p = close;
    } else if (written.startsWith('](', p)) {
      const end = written.indexOf(')', p);
      if (end > 0) p = end;
    } else if (written.startsWith('<br>', p)) p += 3;
    else if (!/[!-/:-@[-`{-~\n]/.test(ch)) out.push(p);
  }
  return out;
}

const inCell = (doc: PMNode, pos: number): boolean => {
  const $pos = doc.resolve(pos);
  for (let d = $pos.depth; d > 0; d--) {
    if (/^table(?:Cell|Header)$/.test($pos.node(d).type.name)) return true;
  }
  return false;
};

/** Every letter of `doc`, which shows `seen`, with the source it came from. */
function lettersIn(doc: PMNode, seen: ParsedSource, grammar: SourceGrammar): Letter[] {
  let text = '';
  const letters: Letter[] = [];
  doc.descendants((node, pos, parent) => {
    let words = '';
    if (node.type.name === CHIP_NODE) words = grammar.chips.charFor(String(node.attrs.raw ?? ''));
    else if (node.isText) {
      const raw = node.text ?? '';
      const code =
        parent?.type.spec.code === true ||
        node.marks.some((m) => m.type.name === 'code' || m.type.name === 'math');
      words = code ? encodeCode(raw, raw.includes('|') && inCell(doc, pos)) : encodeText(raw);
      if (words.length !== raw.length) words = raw;
    }
    for (let i = 0; i < words.length; i++) letters.push({ pos: pos + i, from: -1, to: -1 });
    text += words;
  });
  const { at, end } = alignBlocks(seen, seen.blocks);
  let shown = '';
  const places: number[] = [];
  let start = 0;
  for (const block of seen.blocks) {
    for (const p of lettersOf(block)) {
      shown += block.written[p];
      places.push(start + p);
    }
    start += block.written.length + SEP.length;
  }
  for (const run of matchRuns(text, shown)) {
    for (let i = 0; i < run.n; i++) {
      const letter = letters[run.a + i];
      const p = places[run.b + i];
      if (!letter || p === undefined) continue;
      letter.from = at[p] ?? -1;
      letter.to = end[p] ?? -1;
    }
  }
  return letters;
}

/** What `pos` of a document stands beside. `ahead` asks for the letter after
 *  it first, as the start of a selection does. */
function besideOf(letters: Letter[], pos: number, ahead: boolean): Beside | null {
  const at = new Map(letters.map((l) => [l.pos, l]));
  const next = at.get(pos);
  const before = next && next.from >= 0 ? { at: next.from, side: 1 as const, spaces: 0 } : null;
  if (ahead && before) return before;
  for (let spaces = 0; ; spaces++) {
    const letter = at.get(pos - spaces - 1);
    if (!letter) return before;
    if (letter.to >= 0) return { at: letter.to, side: -1, spaces };
  }
}

/** The position in `doc` beside `place`, or beside the letter nearest to it
 *  when its own is gone. */
function positionOf(doc: PMNode, letters: Letter[], { at, side, spaces }: Beside): number | null {
  let last: Letter | undefined;
  let next: Letter | undefined;
  for (const l of letters) {
    if (l.from < 0) continue;
    if (l.to <= at) last = l;
    else if (l.from >= at) next ??= l;
  }
  const after = last ? at - last.to : Number.POSITIVE_INFINITY;
  const ahead = next ? next.from - at : Number.POSITIVE_INFINITY;
  if (last && (side < 0 ? after <= ahead : after < ahead)) {
    const pos = last.pos + 1;
    const room = Math.min(spaces, doc.resolve(pos).end() - pos);
    return doc.textBetween(pos, pos + room).trim() === '' ? pos + room : pos;
  }
  return next ? next.pos : null;
}

/** Hold `selection`, made in `doc` while it shows `seen`, through `changes` to
 *  the source. What it returns puts it on a transaction whose document shows
 *  the new source; a selection beside no letter stays where the steps took it. */
export function holdSelection(
  doc: PMNode,
  selection: Selection,
  seen: ParsedSource,
  grammar: SourceGrammar,
): (tr: Transaction, now: ParsedSource, changes: Change[][]) => void {
  if (!(selection instanceof TextSelection)) return () => {};
  const letters = lettersIn(doc, seen, grammar);
  const { from, to, empty } = selection;
  const ends = [besideOf(letters, from, !empty), besideOf(letters, to, false)];
  return (tr, now, changes) => {
    const there = lettersIn(tr.doc, now, grammar);
    const [a, b] = ends.map((end) => {
      if (!end) return null;
      const at = changes.reduce((pos, set) => mapPos(set, pos, end.side), end.at);
      return positionOf(tr.doc, there, { ...end, at });
    });
    if (typeof a !== 'number' || typeof b !== 'number') return;
    const typed = ends[1]?.spaces ?? 0;
    if (
      empty &&
      typed > 0 &&
      tr.doc.resolve(a).parentOffset === tr.doc.resolve(a).parent.content.size
    ) {
      // The spaces typed last went with the block the steps left in place.
      const have = / *$/.exec(tr.doc.resolve(a).parent.textContent)?.[0].length ?? 0;
      if (have < typed) {
        tr.insertText(' '.repeat(typed - have), a);
        tr.setSelection(TextSelection.create(tr.doc, a + typed - have));
        return;
      }
    }
    const [anchor, head] = selection.anchor <= selection.head ? [a, b] : [b, a];
    tr.setSelection(TextSelection.between(tr.doc.resolve(anchor), tr.doc.resolve(head)));
  };
}

/** Every letter with the position after it. A block's start counts as one. */
function wordsOf(doc: PMNode): { text: string[]; after: number[] } {
  const text: string[] = [];
  const after: number[] = [];
  doc.descendants((node, pos) => {
    if (node.isTextblock) {
      text.push('\n');
      after.push(pos + 1);
    } else if (node.isText) {
      const words = node.text ?? '';
      for (let i = 0; i < words.length; i++) {
        text.push(words[i] as string);
        after.push(pos + i + 1);
      }
    } else if (node.isInline) {
      text.push(node.type.name);
      after.push(pos + node.nodeSize);
    }
  });
  return { text, after };
}

/** Which letter of the new text the `n`th of the old one became, or the last
 *  one before it that is still there. */
function follow(runs: Run[], n: number): number {
  let out = 0;
  for (const run of runs) {
    if (run.a > n) break;
    out = run.b + Math.min(n - run.a, run.n - 1);
  }
  return out;
}

/** Put `selection`, made in `was`, on the same letters of `tr`'s document, for
 *  a change of this person's own that was taken back. */
export function keepSelection(tr: Transaction, was: PMNode, selection: Selection): void {
  if (!(selection instanceof TextSelection)) return;
  // A caret on an empty line has no letters to go by.
  if (selection.$from.parent.content.size === 0) return;
  const old = wordsOf(was);
  const now = wordsOf(tr.doc);
  const runs = matchRuns(old.text, now.text);
  const place = (pos: number): number | null => {
    let n = old.after.length - 1;
    while (n > 0 && (old.after[n] ?? 0) > pos) n--;
    return now.after[follow(runs, n)] ?? null;
  };
  const anchor = place(selection.anchor);
  const head = place(selection.head);
  if (anchor === null || head === null) return;
  tr.setSelection(TextSelection.between(tr.doc.resolve(anchor), tr.doc.resolve(head)));
}
