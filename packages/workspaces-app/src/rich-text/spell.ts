/**
 * Written markdown (`source-codec.ts`) as a component's source: each literal
 * character in a spelling both a JSX compiler and a markdown reader take as
 * itself, and core's own marks in the author's.
 */
import { startsEntity } from './entities.ts';
import { type Chips, NBSP, SEP, type SourceMode, literalOf, plain } from './source-codec.ts';

/** Markdown's own marks, wherever they stand on a line. */
const MARKUP = /[\\`*_~[\]$|^]/;
/** What only means something at the start of a line. */
const LINE_MARKUP = /[#+\->:]/;
/** A line up to its bullet, with what follows that. */
const BULLET = /(?:^|[\n\ue8ff]) *- $/;
/** The spaces before an item's marker. */
const ITEM = /( *)(?:-|\d+\.) /y;
/** The markers core has already written before a line's words. */
const LINE_LEAD = /(?:^|[\n\ue8ff])\s*(?:(?:[-*>]|\d+\.|#{1,6})\s+)*(\d*)$/;

export const code = (ch: string) => `&#${ch.charCodeAt(0)};`;

export interface Spelling {
  mode: SourceMode;
  /** The line break the source uses. */
  eol: string;
  /** What each line of the source starts with. */
  indent: string;
  emphasis: '*' | '_';
  /** What the author puts before the text of the item on the line at `p`: its
   *  spaces and its bullet. Null leaves them as core writes them. */
  item?: (p: number) => { lead: string; bullet: string } | null;
  /** Places of `written` whose mark MDX would read as the start of something. */
  opens?: ReadonlySet<number>;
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
  const newline = how.eol + how.indent;
  let out = '';
  for (let p = from; p < to; p++) {
    if (how.item && (p === 0 || /[\n\ue8ff]/.test(written[p - 1] as string))) {
      ITEM.lastIndex = p;
      const spaces = ITEM.exec(written)?.[1]?.length;
      const lead = spaces === undefined ? undefined : how.item(p)?.lead;
      if (spaces !== undefined && lead !== undefined && p + spaces < to) {
        out += lead;
        p += spaces;
      }
    }
    const ch = written[p] as string;
    const lit = literalOf(ch);
    if (ch === SEP) out += how.mode === 'comment' ? newline : how.eol + newline;
    else if (ch === '\n') out += written[p + 1] === '\n' ? how.eol : newline;
    else if (ch === NBSP) out += how.mode === 'comment' ? '\u00a0' : '&nbsp;';
    else if (lit === null) {
      // The only bare `<` core writes is a table cell's line break.
      if (written.startsWith('<br>', p) && p + 4 <= to) {
        out += '<br/>';
        p += 3;
      } else if (ch === '*' && written[p - 1] !== '*' && written[p + 1] !== '*') {
        out += how.emphasis;
      } else if (ch === '-' && BULLET.test(written.slice(Math.max(0, p - 40), p + 2))) {
        out += how.item?.(p)?.bullet ?? '-';
      } else out += chips.rawOf(ch) ?? ch;
    } else if (how.mode === 'comment') {
      // Nothing decodes an entity there, so markdown's own escape is used.
      out += how.escape && needsEscape(written, p, lit) ? `\\${lit}` : lit;
    } else if (lit === '<') out += '&lt;';
    // The board builds a component as JSX, which refuses a bare `>`.
    else if (lit === '>') out += '&gt;';
    else if (/[a-z]/.test(lit) || how.opens?.has(p)) out += code(lit);
    else if (lit === '{' || lit === '}') out += code(lit);
    else if (lit === '&') {
      out += startsEntity(plain(written.slice(p, p + 40), chips), 0) ? '&amp;' : '&';
    } else if (how.escape && needsEscape(written, p, lit)) out += lit === '|' ? '\\|' : code(lit);
    else out += lit;
  }
  return out;
}

/** The digits between the start of a line and `p`, or null when anything but
 *  markers and digits stands there. */
const leadTo = (written: string, p: number): string | null =>
  LINE_LEAD.exec(written.slice(Math.max(0, p - 80), p))?.[1] ?? null;

/** A line that MDX reads as a list, a heading, a rule, an equation or a fence,
 *  up to the mark to escape. */
const OPENS =
  /^(?:[-+*](?=[ \t]|$)|-(?=-*[ \t]*$)|#(?=#{0,5}(?:[ \t]|$))|([-_*])(?=(?:[ \t]*\1){2,}[ \t]*$)|\d{1,9}[.)](?=[ \t]|$)|\$\$|~~~)/;
/** A link definition, whose name may go on over lines and is 999 letters at
 *  most, up to its colon. */
const DEFINES = /^\[(?:[^\]\n\ue8ff]|\n(?!\n)){1,999}\]:/;

/** Where a mark in `written` that stands for itself would be read by MDX as the
 *  start of something. Core knows fewer of these, so reading back does not
 *  show them all. */
export function openers(written: string): Set<number> {
  const out = new Set<number>();
  const read = (text: string) => text.replace(/[\ue800-\ue87f]/g, (ch) => literalOf(ch) ?? ch);
  for (const m of written.matchAll(/[^\n\ue8ff]+/g)) {
    const lead = /^\s*(?:(?:[-*>]|\d+\.)\s+)*/.exec(m[0])?.[0].length ?? 0;
    const line = read(m[0].slice(lead));
    const start = m.index + lead;
    const under = written[m.index - 1] === '\n' && /^=+[ \t]*$/.test(line);
    const opens = line.startsWith('[')
      ? DEFINES.exec(read(written.slice(start, start + 1002)))
      : OPENS.exec(line);
    const mark = under ? 1 : (opens?.[0].length ?? 0);
    const at = start + mark - 1;
    if (mark > 0 && literalOf(written[at] ?? '') !== null) out.add(at);
  }
  return out;
}

function needsEscape(written: string, p: number, lit: string): boolean {
  if (MARKUP.test(lit)) return true;
  // The last character of a link's address, or of an entity whose `&` is there.
  if (lit === ')' || lit === ';') {
    let before = '';
    for (const ch of written.slice(Math.max(0, p - 400), p)) before += literalOf(ch) ?? ch;
    return (lit === ')' ? /\]\([^)\n\ue8ff]*$/ : /&#?\w{1,31}$/).test(before);
  }
  if (!LINE_MARKUP.test(lit) && lit !== '.') return false;
  const lead = leadTo(written, p);
  return lead !== null && (lit === '.') === (lead !== '');
}
