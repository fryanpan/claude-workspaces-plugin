/**
 * `<link rel="modulepreload">` for every chunk an entry imports statically.
 *
 * With splitting on, the doc bundle's entry imports shared chunks, and a
 * browser only learns their names once the entry has downloaded and parsed —
 * one more round trip, in series, before the page can run. Naming them in the
 * shell lets the browser fetch them alongside the entry. Lazy chunks (an
 * `import()` such as mermaid's) are left out on purpose: preloading them would
 * put back the bytes splitting took off the first load.
 */

// The closure walk lives in core so the server can name the same chunks for
// the shells it renders itself (Home's `landingModulePreloads`).
import { staticChunkClosure } from '@claude-workspaces/core/asset-manifest';

export { staticChunkClosure, staticImports } from '@claude-workspaces/core/asset-manifest';

/** `html` with one preload link per chunk, at the end of its head. */
export function injectModulePreloads(html: string, chunks: readonly string[]): string {
  if (chunks.length === 0) return html;
  const links = chunks.map((c) => `<link rel="modulepreload" href="/app/${c}" />`).join('\n    ');
  const at = html.indexOf('</head>');
  if (at === -1) return html;
  return `${html.slice(0, at)}  ${links}\n  ${html.slice(at)}`;
}

/**
 * The page with every chunk it needs named in it: the static ones as preloads,
 * and those of each surface in `lazy` (a source file's name, `markdown-mount`)
 * as `cw-keep` links. No browser acts on that `rel`, so the first load is
 * unchanged. The service worker reads it: a doc page kept on the device
 * counts as whole only with its editor, or after a deploy it would show the
 * text and never let the reader type (core's `kept-shell.ts`).
 */
export function nameChunks(
  html: string,
  entry: string,
  lazy: readonly string[],
  read: (name: string) => string | null,
): string {
  const chunks = staticChunkClosure(entry, read);
  const code = [entry, ...chunks].map((n) => read(n) ?? '').join('\n');
  const kept = new Set<string>();
  for (const name of lazy) {
    const chunk = new RegExp(`import\\(["'\`]\\./(${name}-[0-9a-z]{8,}\\.js)["'\`]\\)`).exec(
      code,
    )?.[1];
    if (!chunk) throw new Error(`${entry} imports no ${name} chunk`);
    for (const c of [chunk, ...staticChunkClosure(chunk, read)]) kept.add(c);
  }
  const links = [...kept]
    .filter((c) => !chunks.includes(c))
    .map((c) => `<link rel="cw-keep" href="/app/${c}" />`);
  return injectModulePreloads(html, chunks).replace(
    '</head>',
    [...links.map((l) => `  ${l}\n  `), '</head>'].join(''),
  );
}
