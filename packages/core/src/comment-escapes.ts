/**
 * The backslash escapes a comment's text may hold, for the comment box that
 * writes them and the two renderers that read them (the app's
 * `comment-markdown.ts`, the widget's `widget-comment-markdown.ts`).
 *
 * Fewer than CommonMark's: only a character one of those readers would take
 * for formatting. `\$`, `\.md` and `C:\dir` are the characters written, so a
 * shell command or a path is not rewritten on its way to an agent.
 *
 * A renderer calls `hideEscapes` before it looks for marks and `showEscapes`
 * on what it draws. In between each escaped character is one private-use
 * character, which no mark's pattern matches. Any typed in the comment are
 * dropped first, so a comment cannot forge one.
 */
const HIDEABLE = '\\`*_~[]!-+>#.)<';
const FIRST = 0xe002;
const LAST = FIRST + HIDEABLE.length - 1;
/** Every hidden character. */
export const HIDDEN = new RegExp(
  `[${String.fromCharCode(FIRST)}-${String.fromCharCode(LAST)}]`,
  'g',
);

const hide = (ch: string): string => String.fromCharCode(FIRST + HIDEABLE.indexOf(ch));

/** `<` and `>` as `hideEscapes` leaves them: a bare URL ends at either. */
export const HIDDEN_ANGLES = hide('<') + hide('>');

/** 27 December 2026 UTC: text the box saved before this has `&lt;` where `<`
 *  was typed. Chosen as the day after the expected deploy, not measured. */
export const TYPED_TEXT_SINCE = Date.UTC(2026, 11, 27);

/** Whether the backslash at `at` makes the next character a plain one. Some
 *  only count where they would start a heading, a list or a quote. */
export function isEscape(text: string, at: number): boolean {
  if (text[at] !== '\\') return false;
  const next = text[at + 1] ?? '';
  if (/[\\`*_~[\]!]/.test(next)) return true;
  if (!/[-+>#.)]/.test(next)) return false;
  // Looks back a short way, so a long line of these costs no more than its
  // length. A mark indented further than that starts nothing.
  const before =
    text
      .slice(Math.max(0, at - 40), at)
      .split('\n')
      .at(-1) ?? '';
  if (before.length === 40) return false;
  return /[.)]/.test(next) ? /^[\s>]*\d{1,9}$/.test(before) : /^[\s>]*$/.test(before);
}

/**
 * `text` with each escaped character outside inline code hidden. `entities`
 * also reads one `&lt;` or `&gt;` as its character, and `<https://…>` as the
 * address, for a comment from the box of before December 2026, which stored
 * every `<`, `>` and bare address that way.
 */
export function hideEscapes(text: string, entities = false): string {
  let clean = text.replace(HIDDEN, '');
  // The angle marks go first: the address inside them was escaped too.
  if (entities) {
    clean = clean.replace(/`[^`]+`|<(https?:\/\/[^\s<>]+)>/g, (m, url?: string) => url ?? m);
  }
  return clean.replace(/`[^`]+`|\\[\\`*_~[\]!\-+>#.)]|&[lg]t;/g, (m, at: number) => {
    if (m[0] === '&') return entities ? hide(m === '&lt;' ? '<' : '>') : m;
    return isEscape(clean, at) ? hide(m[1] as string) : m;
  });
}

/** Hidden characters as themselves: plain text, not HTML. */
export function showEscapes(text: string): string {
  return text.replace(HIDDEN, (ch) => HIDEABLE[ch.charCodeAt(0) - FIRST] as string);
}
