/**
 * Which characters of the source each character of a block's written markdown
 * came from, so an edit to one can be made to the other.
 */
import { matchRuns } from './diff.ts';
import type { ParsedSource, SourceBlock } from './source-blocks.ts';
import { type Masked, literalOf } from './source-codec.ts';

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

/** For each character of `blocks` written one after another, where the source
 *  it came from starts and ends. */
export function alignBlocks(
  was: ParsedSource,
  blocks: readonly SourceBlock[],
): { at: number[]; end: number[] } {
  const at: number[] = [];
  const end: number[] = [];
  blocks.forEach((b, k) => {
    const prev = blocks[k - 1];
    if (prev) {
      at.push(prev.to);
      end.push(b.from);
    }
    alignBlock(was, b, at, end);
  });
  return { at, end };
}

/** Append, for each character of `block.written`, the source it came from. */
function alignBlock(was: ParsedSource, block: SourceBlock, at: number[], end: number[]): void {
  const { masked } = was;
  const written = block.written.split('\n');
  const source = masked.text.slice(block.maskFrom, block.maskTo).split('\n');
  // Line by line where the lines pair up, so a table's padding or a long
  // list's indentation adds up over one line and not over all of them.
  const paired = written.length === source.length;
  let from = block.maskFrom;
  let stop = block.from;
  const lines = paired ? written.map((w, k) => [w, source[k] ?? ''] as const) : null;
  for (const [k, [w, m]] of (lines ?? [[block.written, source.join('\n')] as const]).entries()) {
    if (k > 0) {
      at.push(masked.at[from - 1] ?? block.to);
      end.push(masked.end[from - 1] ?? block.to);
      stop = masked.end[from - 1] ?? block.to;
    }
    alignLine(masked, fold(w), fold(m), from, stop, block.to, at, end);
    from += m.length + 1;
  }
}

/** One stretch: `w` written, `m` masked from `from` on. `stop` is where what
 *  stands before it ends in the source, and `to` where the block does. */
function alignLine(
  masked: Masked,
  w: string,
  m: string,
  from: number,
  stop: number,
  to: number,
  at: number[],
  end: number[],
): void {
  const srcAt = (i: number) => masked.at[from + i] ?? to;
  const srcEnd = (i: number) => (i < 0 ? stop : (masked.end[from + i] ?? to));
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
