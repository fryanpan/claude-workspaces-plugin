/** The character entities a component's source may hold, and what each shows. */

/** However many zeros a number starts with, a JSX compiler reads it. */
const ENTITY = /&(?:#\d+|#[xX][0-9a-fA-F]+|[A-Za-z][A-Za-z0-9]{1,31});/y;

/** Whether the `&` at `at` would be read as the start of an entity. */
export function startsEntity(text: string, at: number): boolean {
  ENTITY.lastIndex = at;
  return ENTITY.test(text);
}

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
export function entityChar(entity: string): string | null {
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
  // The last range is the one `source-codec.ts` keeps for its own marks.
  return ch !== '\u00a0' && /^[\s\u200b-\u200f\u2028-\u202e\ufeff\ue800-\uefff]$/.test(ch)
    ? null
    : ch;
}

/** The five escapes code is stored with; nothing else in code is an escape. */
export const CODE_ESCAPE = /&(?:lt|gt|amp|#123|#125|#[xX]7[bBdD]);/y;
