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

const RESERVED = /[\ue800-\uefff]/;
const PUNCTUATION = /[!-/:-@[-`{-~]/;

export const literal = (ch: string): string => String.fromCharCode(LITERAL + ch.charCodeAt(0));

/** The character a literal stands for, or null for any other character. */
export function literalOf(ch: string): string | null {
  const code = ch.charCodeAt(0);
  return code >= LITERAL && code <= LAST_LITERAL ? String.fromCharCode(code - LITERAL) : null;
}

/** Source kept as it is and shown as a fixed chip: each spelling has one
 *  private-use character for as long as the editor lives. */
export class Chips {
  private readonly raws: string[] = [];

  charFor(raw: string): string {
    let n = this.raws.indexOf(raw);
    if (n < 0) n = this.raws.push(raw) - 1;
    if (FIRST_CHIP + n > LAST_RESERVED) throw new Error('This text holds too many tags to edit.');
    return String.fromCharCode(FIRST_CHIP + n);
  }

  rawOf(ch: string): string | null {
    return this.raws[ch.charCodeAt(0) - FIRST_CHIP] ?? null;
  }

  has(raw: string): boolean {
    return this.raws.includes(raw);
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

const ENTITY = /&(?:#\d{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});/y;

/** Whether the `&` at `at` would be read as the start of an entity. */
export function startsEntity(text: string, at: number): boolean {
  ENTITY.lastIndex = at;
  return ENTITY.test(text);
}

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
      ch === '{' ||
      ch === '}' ||
      (ch === '&' && startsEntity(text, i)) ||
      (inCell && ch === '|');
    out += special ? literal(ch) : ch;
  }
  return out;
}

/** An address inside `(…)`, which has no escapes of its own in core. */
export function encodeHref(href: string): string {
  let out = '';
  for (let i = 0; i < href.length; i++) {
    const ch = href[i] as string;
    if (RESERVED.test(ch)) continue;
    if (/[\s<>{})|]/.test(ch))
      out += `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`;
    else out += ch === '&' && startsEntity(href, i) ? literal(ch) : ch;
  }
  return out;
}

// ── Source → masked text ───────────────────────────────────────────────────

const NAMED: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  copy: '©',
  reg: '®',
  trade: '™',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  laquo: '«',
  raquo: '»',
  bull: '•',
  middot: '·',
  times: '×',
  divide: '÷',
  minus: '−',
  plusmn: '±',
  deg: '°',
  euro: '€',
  pound: '£',
  cent: '¢',
  yen: '¥',
  sect: '§',
  para: '¶',
  larr: '←',
  rarr: '→',
  uarr: '↑',
  darr: '↓',
  frac12: '½',
  frac14: '¼',
  frac34: '¾',
  eacute: 'é',
  egrave: 'è',
  agrave: 'à',
  ccedil: 'ç',
  ntilde: 'ñ',
  ouml: 'ö',
  uuml: 'ü',
  auml: 'ä',
};

/** The one visible character an entity names, or null: an unknown name or a
 *  space or control character, which would vanish from the page as text. */
function entityChar(entity: string): string | null {
  const body = entity.slice(1, -1);
  if (body[0] !== '#') return Object.hasOwn(NAMED, body) ? (NAMED[body] as string) : null;
  const code = /^#[xX]/.test(body)
    ? Number.parseInt(body.slice(2), 16)
    : Number.parseInt(body.slice(1), 10);
  if (
    code < 0x20 ||
    (code >= 0x7f && code < 0xa0) ||
    code > 0x10ffff ||
    (code >= 0xd800 && code <= 0xdfff)
  )
    return null;
  const ch = String.fromCodePoint(code);
  return ch !== '\u00a0' && (/^[\s\u200b-\u200f\u2028-\u202e\ufeff]$/.test(ch) || RESERVED.test(ch))
    ? null
    : ch;
}

/** Masked text, and for each of its characters the source it stands for. */
export interface Masked {
  text: string;
  at: number[];
  end: number[];
}

class MaskBuilder {
  private text = '';
  private readonly at: number[] = [];
  private readonly end: number[] = [];

  /** `chars` stands for source `from`..`to`. */
  put(chars: string, from: number, to: number): void {
    for (let i = 0; i < chars.length; i++) {
      this.text += chars[i];
      this.at.push(i === 0 ? from : to);
      this.end.push(to);
    }
  }

  done(): Masked {
    return { text: this.text, at: this.at, end: this.end };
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
      return lineEnd(s, at);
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

/** The five escapes code is stored with; nothing else in code is an escape. */
const CODE_ESCAPE = /&(?:lt|gt|amp|#123|#125|#[xX]7[bBdD]);/y;

function maskText(s: string, chips: Chips): Masked {
  const out = new MaskBuilder();
  // A blank first line, or a range that opens on `---` reads as front matter.
  out.put('\n', 0, 0);
  let i = 0;
  let line = '';
  let table = false;
  let paragraphEnd = -1;
  let noMathBefore = 0;

  const verbatim = (to: number) => {
    while (i < to) {
      CODE_ESCAPE.lastIndex = i;
      const esc = s[i] === '&' ? CODE_ESCAPE.exec(s)?.[0] : undefined;
      if (esc) {
        out.put(literal(entityChar(esc) as string), i, i + esc.length);
        i += esc.length;
      } else if (s[i] === '\r' && s[i + 1] === '\n') {
        out.put('\n', i, i + 2);
        i += 2;
      } else if (table && s[i] === '\\' && s[i + 1] === '|') {
        out.put(literal('|'), i, i + 2);
        i += 2;
      } else {
        out.put(s[i] as string, i, i + 1);
        i++;
      }
    }
  };
  const chip = (to: number) => {
    out.put(chips.charFor(s.slice(i, to)), i, to);
    i = to;
  };

  while (i < s.length) {
    if (i === 0 || s[i - 1] === '\n') {
      const fenced = fencedEnd(s, i);
      table = false;
      if (fenced !== null) {
        verbatim(fenced);
        continue;
      }
      line = s.slice(i, lineEnd(s, i));
      table = isTableLine(line);
    }
    const ch = s[i] as string;
    const next = s[i + 1] ?? '';
    if (ch === '\r' && next === '\n') {
      out.put('\n', i, i + 2);
      i += 2;
    } else if (ch === ' ' && next === ' ') {
      let to = i;
      while (s[to] === ' ') to++;
      const nl = lineEnd(s, to);
      const atEnd = nl < s.length && s.slice(to, nl).trim() === '';
      if (atEnd && breaksInto(line, s.slice(nl + 1, lineEnd(s, nl + 1)))) {
        out.put('\\', i, to);
        i = to;
      } else {
        while (i < to) out.put(' ', i, ++i);
      }
    } else if (ch === '\\' && PUNCTUATION.test(next)) {
      out.put(literal(next), i, i + 2);
      i += 2;
    } else if (ch === '`' && next !== '`' && next !== '') {
      if (paragraphEnd <= i) {
        const blank = /\n[ \t]*\r?\n/g;
        blank.lastIndex = i;
        paragraphEnd = blank.exec(s)?.index ?? s.length;
      }
      const close = s.indexOf('`', i + 1);
      if (close > 0 && close < paragraphEnd) verbatim(close + 1);
      else {
        out.put(ch, i, i + 1);
        i++;
      }
    } else if (ch === '$' && i >= noMathBefore) {
      const math = mathTextAt(s, i);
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
    } else if (ch === '<' || ch === '{') {
      const br = table && ch === '<' ? /^<br\s*\/?>/i.exec(s.slice(i, i + 12))?.[0] : undefined;
      const comment = ch === '<' && s.startsWith('<!--', i) ? s.indexOf('-->', i + 4) : -1;
      const to = br ? null : comment > 0 ? comment + 3 : mdxInlineEnd(s, i);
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
  return out.done();
}

function maskComment(s: string, indent: string): Masked {
  const out = new MaskBuilder();
  out.put('\n', 0, 0);
  /** The line before this one, and where it stopped. */
  let prev: { text: string; stop: number } | null = null;
  let fenced = false;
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
      if (!fenced && !joined) out.put('\n', i, i);
    }
    if (CODE_FENCE.test(text)) fenced = !fenced;
    while (i < stop) {
      if (s.startsWith('*\\/', i)) {
        out.put(literal('*'), i, i + 1);
        out.put(literal('/'), i + 1, i + 3);
        i += 3;
      } else {
        const ch = s[i] as string;
        out.put(ch === '\u00a0' ? NBSP : ch, i, i + 1);
        i++;
      }
    }
    prev = { text, stop };
  }
  return out.done();
}

/** Mask `source`. `indent` is what a comment item's further lines start with. */
export function mask(source: string, chips: Chips, mode: SourceMode, indent: string): Masked {
  if (RESERVED.test(source)) {
    throw new Error('This text holds private-use characters the editor cannot show.');
  }
  return mode === 'text' ? maskText(source, chips) : maskComment(source, indent);
}

// ── Written markdown → source ──────────────────────────────────────────────

/** Markdown's own marks, wherever they stand on a line. */
const MARKUP = /[\\`*_~[\]$|^]/;
/** What only means something at the start of a line. */
const LINE_MARKUP = /[#+\->:]/;
/** The markers core has already written before a line's words. */
const LINE_LEAD = /(?:^|[\n\ue8ff])\s*(?:(?:[-*>]|\d+\.|#{1,6})\s+)*(\d*)$/;

const code = (ch: string) => `&#${ch.charCodeAt(0)};`;

export interface Spelling {
  mode: SourceMode;
  /** The line break the source uses. */
  eol: string;
  indent: string;
  /** Also escape a literal character markdown could read as markup. */
  escape: boolean;
}

/** `written[from..to]` as source. The rest of `written` is its context. */
export function spell(
  written: string,
  from: number,
  to: number,
  chips: Chips,
  how: Spelling,
): string {
  const newline = how.mode === 'comment' ? how.eol + how.indent : how.eol;
  let out = '';
  for (let p = from; p < to; p++) {
    const ch = written[p] as string;
    const lit = literalOf(ch);
    if (ch === SEP) out += how.mode === 'comment' ? newline : newline + newline;
    else if (ch === '\n') out += newline;
    else if (ch === NBSP) out += how.mode === 'comment' ? '\u00a0' : '&nbsp;';
    else if (lit === null) {
      // The only bare `<` core writes is a table cell's line break.
      if (written.startsWith('<br>', p) && p + 4 <= to) {
        out += '<br/>';
        p += 3;
      } else out += chips.rawOf(ch) ?? ch;
    } else if (how.mode === 'comment') out += lit;
    else if (lit === '<') out += '&lt;';
    else if (lit === '{' || lit === '}') out += code(lit);
    else if (lit === '&') {
      out += startsEntity(plain(written.slice(p, p + 40), chips), 0) ? '&amp;' : '&';
    } else if (how.escape && needsEscape(written, p, lit)) out += code(lit);
    else out += lit;
  }
  return out;
}

function needsEscape(written: string, p: number, lit: string): boolean {
  if (MARKUP.test(lit)) return true;
  if (!LINE_MARKUP.test(lit) && lit !== '.') return false;
  const lead = LINE_LEAD.exec(written.slice(Math.max(0, p - 80), p));
  return lead !== null && (lit === '.') === (lead[1] !== '');
}
