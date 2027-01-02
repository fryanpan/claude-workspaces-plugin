/**
 * `next` as a same-origin path, or `/`. An absolute or scheme-relative value
 * would make a redirect to it an open one, and browsers read `\` as `/`.
 */
export function sameOriginPath(raw: string | null): string {
  // Whitespace and control characters too: a browser drops a tab from a
  // Location, so `/\t/evil.example` would arrive as `//evil.example`.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing them is the point
  if (!raw || !/^\/(?![/\\])/.test(raw) || /[\s\x00-\x1f\x7f\\]/.test(raw)) return '/';
  // And resolved the way a browser resolves a Location, against a stand-in
  // origin: anything that lands elsewhere is not a path on this one.
  const base = 'http://same-origin.invalid';
  try {
    const u = new URL(raw, base);
    return u.origin === base ? `${u.pathname}${u.search}${u.hash}` : '/';
  } catch {
    return '/';
  }
}
