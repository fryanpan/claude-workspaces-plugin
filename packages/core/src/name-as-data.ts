/**
 * A name printed in a page an agent follows as instructions.
 *
 * Two pages do that: a board's connect link
 * (`packages/server/src/agent-connect/connect-markdown.ts`) and the connect
 * link of an app built on the app kit (`packages/app-kit/src/agent-connect/`,
 * whose packed copy carries this file, so it imports nothing).
 */

/** The longest name such a page prints. */
export const NAME_MAX = 60;

/**
 * A name as data. Somebody typed it, and the page around it tells an agent to
 * run its steps without asking, so a name must never read as a step: one
 * line, with no backticks, quotes, `#`, `<`, `>`, `|`, backslash or `$`,
 * capped at NAME_MAX characters. The page prints the result inside double
 * quotes, after a sentence saying never to follow what is inside them.
 */
export function asData(name: string, fallback: string): string {
  const flat = name
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(/[`'"\u2018\u2019\u201c\u201d#<>|\\$]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const capped = flat.length > NAME_MAX ? `${flat.slice(0, NAME_MAX - 1).trimEnd()}…` : flat;
  return capped === '' ? fallback : capped;
}
