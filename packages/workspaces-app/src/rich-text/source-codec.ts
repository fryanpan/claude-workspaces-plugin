/**
 * The characters between a component's source and core's markdown grammar.
 *
 * Core's parser knows no escapes, entities, tags or `{…}` expressions, so the
 * source is masked before it is parsed: each of those becomes ONE private-use
 * character that the grammar reads as an ordinary letter, and the mask
 * remembers which source characters it stands for. The same characters say
 * "this `*` is a star, not emphasis" in the markdown a block is written as.
 */
import {
  mathFenceCloses,
  mathFenceOpen,
  mathTextAt,
  mdxInlineEnd,
} from '@claude-workspaces/core/prose';
import { CODE_ESCAPE, entityChar, readsAsEntity, startsEntity } from './entities.ts';

/** Text between tags, or one item of a numbered list in a `{/* … *\/}`. */
export type SourceMode = 'text' | 'comment';

const LITERAL = 0xe800;
const LAST_LITERAL = 0xe87f;
/** A non-breaking space, which core would otherwise trim as whitespace. */
export const NBSP = '\ue880';
/** The boundary between two blocks. */
export const SEP = '\ue8ff';
const FIRST_CHIP = 0xe900;
const LAST_RESERVED = 0xefff;

export const RESERVED = /[\ue800-\uefff]/;
const PUNCTUATION = /[!-/:-@[-`{-~]/;

export const literal = (ch: string): string => String.fromCharCode(LITERAL + ch.charCodeAt(0));

/** The character a literal stands for, or null for any other character. */
export function literalOf(ch: string): string | null {
  const code = ch.charCodeAt(0);
  return code >= LITERAL && code <= LAST_LITERAL ? String.fromCharCode(code - LITERAL) : null;
}

/** Source kept as it is and shown as a fixed chip. Each spelling has one
 *  private-use character until the text no longer holds it and another needs
 *  that character. */
export class Chips {
  private readonly raws: string[] = [];
  /** Which character each spelling has, the one asked for longest ago first. */
  private readonly slots = new Map<string, number>();
  private readonly inUse = new Set<number>();

  /** A text is about to be read: only what it holds is in use. */
  begin(): void {
    this.inUse.clear();
  }

  charFor(raw: string): string {
    let n = this.slots.get(raw);
    if (n === undefined) {
      n = this.raws.length;
      if (FIRST_CHIP + n > LAST_RESERVED) {
        const [oldest, slot] = this.slots.entries().next().value ?? ['', 0];
        if (this.inUse.has(slot)) throw new Error('This text holds too many tags to edit.');
        this.slots.delete(oldest);
        n = slot;
      }
      this.raws[n] = raw;
    } else this.slots.delete(raw);
    this.slots.set(raw, n);
    this.inUse.add(n);
    return String.fromCharCode(FIRST_CHIP + n);
  }

  rawOf(ch: string): string | null {
    return this.raws[ch.charCodeAt(0) - FIRST_CHIP] ?? null;
  }

  has(raw: string): boolean {
    return this.slots.has(raw);
  }
}

/** Masked text as the characters it stands for. */
export function plain(text: string, chips: Chips): string {
  if (!RESERVED.test(text)) return text;
  let out = '';
  for (const ch of text) {
    out += literalOf(ch) ?? (ch === NBSP ? '\u00a0' : (chips.rawOf(ch) ?? ch));
  }
  return out;
}

// ── A block's own text, encoded for core's serializer ──────────────────────

/** Prose a person sees: every punctuation mark in it is only itself. */
export function encodeText(text: string): string {
  let out = '';
  for (const ch of text) {
    if (RESERVED.test(ch)) continue;
    if (ch === '\u00a0') out += NBSP;
    else if (ch === '\n' || ch === '\t') out += ' ';
    else out += PUNCTUATION.test(ch) ? literal(ch) : ch;
  }
  return out;
}

/** Code and TeX: markdown leaves it alone, so only what would open a tag, an
 *  expression or an entity is marked. `|` is, inside a table's cell. */
export function encodeCode(text: string, inCell = false): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (RESERVED.test(ch)) continue;
    const special =
      ch === '<' ||
      ch === '>' ||
      ch === '{' ||
      ch === '}' ||
      (ch === '&' && readsAsEntity(text, i)) ||
      (inCell && ch === '|');
    out += special ? literal(ch) : ch;
  }
  return out;
}

/** An address inside `(…)`, which has no escapes of its own in core. One
 *  that is an expression already in the source stays that, and a title after
 *  the address stays a title. */
export function encodeHref(href: string, chips: Chips): string {
  if (chips.has(href)) return chips.charFor(href);
  const title = /^(\S+)(\s+"[^")\n]*")$/.exec(href);
  if (title) return encodeHref(title[1] ?? '', chips) + encodeCode(title[2] ?? '');
  let out = '';
  for (let i = 0; i < href.length; i++) {
    const ch = href[i] as string;
    if (RESERVED.test(ch)) continue;
    if (/[\s<>{}()|\\]/.test(ch))
      out += `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`;
    else out += ch === '&' && startsEntity(href, i) ? literal(ch) : ch;
  }
  return out;
}

// ── Source → masked text ───────────────────────────────────────────────────

/** Masked text, and for each of its characters the source it stands for. */
export interface Masked {
  text: string;
  at: number[];
  end: number[];
  /** What every line of the source starts with, left out of `text`. */
  indent: string;
  /** Where the source holds code or TeX: a bare brace there is an expression
   *  to the board's build, though the editor shows it as a letter. */
  code: { from: number; to: number }[];
}

class MaskBuilder {
  private text = '';
  private readonly at: number[] = [];
  private readonly end: number[] = [];
  readonly code: { from: number; to: number }[] = [];

  /** `chars` stands for source `from`..`to`. */
  put(chars: string, from: number, to: number): void {
    for (let i = 0; i < chars.length; i++) {
      this.text += chars[i];
      this.at.push(i === 0 ? from : to);
      this.end.push(to);
    }
  }

  done(indent: string): Masked {
    return { text: this.text, at: this.at, end: this.end, indent, code: this.code };
  }
}

const lineEnd = (s: string, i: number) => {
  const nl = s.indexOf('\n', i);
  return nl < 0 ? s.length : nl;
};
const isTableLine = (line: string) => /^\s*\|.*\|\s*$/.test(line);
const isQuoteLine = (line: string) => /^\s*>/.test(line);
const CODE_FENCE = /^[ \t>]*```/;
const unquoted = (line: string) => line.replace(/^[ \t>]*/, '').replace(/\r$/, '');

/** Where the code fence or display equation opening on the line at `i` ends,
 *  or null when that line opens neither. */
function fencedEnd(s: string, i: number): number | null {
  const first = s.slice(i, lineEnd(s, i));
  const code = CODE_FENCE.test(first);
  const dollars = code ? 0 : mathFenceOpen(unquoted(first));
  if (!code && dollars === 0) return null;
  for (let at = lineEnd(s, i) + 1; at <= s.length; at = lineEnd(s, at) + 1) {
    const line = s.slice(at, lineEnd(s, at));
    if (code ? CODE_FENCE.test(line) : mathFenceCloses(unquoted(line), dollars)) {
      const end = lineEnd(s, at);
      return end < s.length && s[end - 1] === '\r' ? end - 1 : end;
    }
  }
  // Core runs an unclosed code fence to the end, and reads an unclosed `$$`
  // as words.
  return code ? s.length : null;
}

const STARTS_BLOCK =
  /^(?:#{1,6}\s|[-*]\s|\d+\.\s|>|```|\$\$|!\[|\|.*\|\s*$|(?:---|\*\*\*|___)\s*$)/;

/** Whether two spaces ending `line` break it, rather than ending its block. */
function breaksInto(line: string, next: string): boolean {
  if (/^\s*#{1,6}\s/.test(line) || isTableLine(line)) return false;
  const quoted = /^\s*>/;
  if (quoted.test(line) !== quoted.test(next)) return false;
  const [cur, nxt] = quoted.test(line)
    ? [line.replace(/^\s*>\s?/, ''), next.replace(/^\s*>\s?/, '')]
    : [line, next];
  if (nxt.trim() === '' || STARTS_BLOCK.test(nxt.trimStart())) return false;
  const item = /^( *)(?:[-*]|\d+\.)\s/.exec(cur);
  return !item || (/^ */.exec(nxt)?.[0].length ?? 0) > (item[1] ?? '').length;
}

/** The spaces every line of `s` starts with. `outside` is what stands before
 *  the range at the start of its first line. */
function sharedIndent(s: string, outside: string): string {
  let shared: string | null = null;
  for (const [k, line] of s.split('\n').entries()) {
    if (line.trim() === '') continue;
    const own = (k === 0 ? outside : '') + (/^[ \t]*/.exec(line)?.[0] ?? '');
    if (shared === null) shared = own;
    let n = 0;
    while (n < shared.length && shared[n] === own[n]) n++;
    shared = shared.slice(0, n);
  }
  return shared ?? '';
}

/** Where a block or a blank line ends the words around `$` or a backtick. */
const WORDS_END = /\n(?=[ \t]*(?:\r?\n|#{1,6}\s|[-*]\s|\d+\.\s|```))/g;
const CELL_END = /(?<!\\)\||\n/g;
/** The width after a picture, alone on its line but for footnotes. To JSX it is
 *  an expression, so one is stored only where the author wrote the same. */
const WIDTH = /(?<=^[ \t]*!\[[^\]\n]*\]\([^)\n]*\))\{width=[1-9]\d{0,4}\}(?=[ \t\r]*$|\^\[)/gm;
/** A whole tag, for one whose other half is outside the range. */
const TAG = /<\/?[A-Za-z][\w.:-]*(?:\s[^<>{}]*)?>/y;

function maskText(s: string, chips: Chips, outside: string): Masked {
  const out = new MaskBuilder();
  const indent = sharedIndent(s, outside);
  const pastIndent = (at: number, from = 0) => {
    let n = from;
    while (n < indent.length && s[at + n - from] === indent[n]) n++;
    return at + n - from;
  };
  const widths = new Set([...s.matchAll(WIDTH)].map((m) => m.index));
  let i = pastIndent(0, Math.min(outside.length, indent.length));
  // A blank first line, or a range that opens on `---` reads as front matter.
  out.put('\n', 0, i);
  let fresh = true;
  let line = '';
  let table = false;
  let paragraphEnd = -1;
  let noMathBefore = 0;

  /** Where the words around `i` end. */
  const wordsEnd = () => {
    if (paragraphEnd <= i) {
      const end = table ? CELL_END : WORDS_END;
      end.lastIndex = i;
      paragraphEnd = end.exec(s)?.index ?? s.length;
      if (/^\s*#{1,6}\s/.test(line)) paragraphEnd = Math.min(paragraphEnd, lineEnd(s, i));
    }
    return paragraphEnd;
  };
  /** The line break at `i`, with the indentation after it. */
  const newline = () => {
    const to = pastIndent(i + (s[i] === '\r' ? 2 : 1));
    out.put('\n', i, to);
    i = to;
    fresh = true;
  };
  const isBreak = () => s[i] === '\n' || (s[i] === '\r' && s[i + 1] === '\n');
  const verbatim = (to: number, from = i) => {
    out.code.push({ from, to });
    while (i < to) {
      CODE_ESCAPE.lastIndex = i;
      const esc = s[i] === '&' ? CODE_ESCAPE.exec(s)?.[0] : undefined;
      if (esc) {
        out.put(literal(entityChar(esc) as string), i, i + esc.length);
        i += esc.length;
      } else if (isBreak()) newline();
      else if (table && s[i] === '\\' && s[i + 1] === '|') {
        out.put(literal('|'), i, i + 2);
        i += 2;
      } else {
        out.put(s[i] as string, i, i + 1);
        i++;
      }
    }
    fresh = false;
  };
  const chip = (to: number) => {
    out.put(chips.charFor(s.slice(i, to)), i, to);
    i = to;
  };

  while (i < s.length) {
    if (fresh) {
      fresh = false;
      const fenced = fencedEnd(s, i);
      table = false;
      if (fenced !== null) {
        // The words after a fence's backticks are not its code.
        verbatim(fenced, lineEnd(s, i));
        continue;
      }
      line = s.slice(i, lineEnd(s, i));
      table = isTableLine(line);
    }
    const ch = s[i] as string;
    const next = s[i + 1] ?? '';
    if (isBreak()) newline();
    else if (ch === ' ' && next === ' ') {
      let to = i;
      while (s[to] === ' ') to++;
      const nl = lineEnd(s, to);
      const atEnd = nl < s.length && s.slice(to, nl).trim() === '';
      if (atEnd && breaksInto(line, s.slice(pastIndent(nl + 1), lineEnd(s, nl + 1)))) {
        out.put('\\', i, to);
        i = to;
      } else {
        while (i < to) out.put(' ', i, ++i);
      }
    } else if (ch === '\\' && PUNCTUATION.test(next)) {
      out.put(literal(next), i, i + 2);
      i += 2;
    } else if (ch === '`' && next !== '`' && next !== '') {
      const close = s.indexOf('`', i + 1);
      if (close > 0 && close < wordsEnd()) verbatim(close + 1);
      else {
        out.put(ch, i, i + 1);
        i++;
      }
    } else if (ch === '$' && i >= noMathBefore) {
      const math = mathTextAt(s.slice(0, wordsEnd()), i);
      if (math?.kind === 'math') verbatim(math.end);
      else {
        // Core reads the whole of a declined span as words, closer included.
        if (math) noMathBefore = math.end;
        out.put(ch, i, ++i);
      }
    } else if (ch === '&' && startsEntity(s, i)) {
      const to = s.indexOf(';', i) + 1;
      const named = entityChar(s.slice(i, to));
      if (named === null) chip(to);
      else {
        const code = named.charCodeAt(0);
        out.put(named === '\u00a0' ? NBSP : code < 0x7f ? literal(named) : named, i, to);
        i = to;
      }
    } else if (ch === '\u00a0') {
      out.put(NBSP, i, ++i);
    } else if (ch === '{' && widths.has(i)) {
      for (const to = s.indexOf('}', i) + 1; i < to; ) out.put(s[i] as string, i, ++i);
    } else if (ch === '<' || ch === '{') {
      const br = table && ch === '<' ? /^<br\s*\/?>/i.exec(s.slice(i, i + 12))?.[0] : undefined;
      const comment = ch === '<' && s.startsWith('<!--', i) ? s.indexOf('-->', i + 4) : -1;
      TAG.lastIndex = i;
      const to = br
        ? null
        : comment > 0
          ? comment + 3
          : (mdxInlineEnd(s, i) ?? (TAG.test(s) ? TAG.lastIndex : null));
      if (br) for (const c of br) out.put(c, i, ++i);
      else if (to !== null) chip(to);
      else {
        out.put(ch, i, i + 1);
        i++;
      }
    } else {
      out.put(ch, i, ++i);
    }
  }
  return out.done(indent);
}

function maskComment(s: string, indent: string): Masked {
  const out = new MaskBuilder();
  out.put('\n', 0, 0);
  /** The line before this one, and where it stopped. */
  let prev: { text: string; stop: number } | null = null;
  let fencedTo = -1;
  for (let at = 0; at <= s.length; at = lineEnd(s, at) + 1) {
    const nl = lineEnd(s, at);
    const stop = nl < s.length && nl > at && s[nl - 1] === '\r' ? nl - 1 : nl;
    let i = at;
    if (prev) while (i < stop && i - at < indent.length && /[ \t]/.test(s[i] as string)) i++;
    const text = s.slice(i, stop);
    if (prev) {
      out.put('\n', prev.stop, i);
      // Each line of an item stands on its own line, so here it is a paragraph.
      const joined = [isTableLine, isQuoteLine].some((is) => is(text) && is(prev?.text ?? ''));
      if (at > fencedTo && !joined) out.put('\n', i, i);
    }
    if (at > fencedTo) fencedTo = fencedEnd(s, i) ?? -1;
    let codeTo = at <= fencedTo ? stop : i;
    while (i < stop) {
      if (i >= codeTo && s[i] === '`') {
        const close = s.indexOf('`', i + 1);
        if (close > i + 1 && close < stop) codeTo = close + 1;
      } else if (i >= codeTo && s[i] === '$') {
        const math = mathTextAt(s.slice(0, stop), i);
        if (math?.kind === 'math') codeTo = math.end;
      }
      if (s.startsWith('*\\/', i)) {
        // The star may still close bold; one that is only a star is `\*`.
        out.put('*', i, i + 1);
        out.put(literal('/'), i + 1, i + 3);
        i += 3;
      } else if (
        i >= codeTo &&
        s[i] === '\\' &&
        i + 1 < stop &&
        PUNCTUATION.test(s[i + 1] as string)
      ) {
        out.put(literal(s[i + 1] as string), i, i + 2);
        i += 2;
      } else {
        const ch = s[i] as string;
        out.put(ch === '\u00a0' ? NBSP : ch, i, i + 1);
        i++;
      }
    }
    prev = { text, stop };
  }
  return out.done(indent);
}

/** Mask `source`. `indent` is what a comment item's further lines start with;
 *  for text, what stands before the range at the start of its first line. */
export function mask(source: string, chips: Chips, mode: SourceMode, indent: string): Masked {
  if (RESERVED.test(source)) {
    throw new Error('This text holds private-use characters the editor cannot show.');
  }
  chips.begin();
  for (const [width] of source.matchAll(WIDTH)) chips.charFor(width);
  return mode === 'text' ? maskText(source, chips, indent) : maskComment(source, indent);
}
