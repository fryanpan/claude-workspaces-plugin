/**
 * A doc image's display address, kept apart from the Tiptap extension in
 * `doc-image-src.ts` so the doc page's first paint (`doc/prose-paint.ts`) can
 * resolve an image without loading the editor.
 */
import { imagePath } from '@claude-workspaces/core/image-versions';
import { api } from './doc-path.ts';

/**
 * Where an image a doc names by a RELATIVE path is fetched from.
 *
 * `![chart](img/chart.png)` is written against the `.md`'s own folder, which
 * is how GitHub reads it. The editor page is `/workspaces/<ws>/docs/<id>`, so a
 * browser left to resolve the path itself asks for `/workspaces/<ws>/docs/img/…`
 * — a doc that does not exist. The server serves the doc's folder at
 * `…/docs/<id>/assets/` (`server/src/routes/doc-assets.ts`), and this is the
 * one place a `src` is turned into that address.
 *
 * Only the DOM sees the address. The node keeps the path as written, so the
 * `.md` on disk keeps it too.
 */
export function docAssetsBase(docId: string, workspaceId?: string | null): string {
  return `${api(`docs/${encodeURIComponent(docId)}/assets`, workspaceId)}/`;
}

function decodeSafe(seg: string): string {
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

/**
 * The address the browser fetches for `src`.
 *
 * `version` is the file's mtime from the doc's `imageVersions` map
 * (`@claude-workspaces/core/image-versions`). It goes on as `?v=`, so a file
 * that changed is a new address no cache has an answer for.
 */
export function toDisplaySrc(src: string, base: string | undefined, version?: number): string {
  if (!base) return src;
  const p = imagePath(src);
  if (!p) return src;
  const path = base + p.segments.map((s) => encodeURIComponent(s)).join('/');
  // A `..` in the address would be folded by the browser before it left the
  // page, `%2E%2E` too, and climb out of `assets/`; the climb goes as `up`.
  const query = [
    ...(p.up > 0 ? [`${UP_PARAM}=${p.up}`] : []),
    ...(version === undefined ? [] : [`v=${encodeURIComponent(String(version))}`]),
  ];
  return query.length === 0 ? path : `${path}?${query.join('&')}`;
}

/** The query parameter that carries how many folders above the `.md` an image's path climbs. */
export const UP_PARAM = 'up';

/** The `up` part of a display address's query, kept by anything that rewrites the rest. */
export function climbQuery(displaySrc: string): string {
  const query = displaySrc.split('?')[1]?.split('#')[0] ?? '';
  const up = new URLSearchParams(query).get(UP_PARAM);
  return up === null ? '' : `${UP_PARAM}=${encodeURIComponent(up)}`;
}

/**
 * The reverse, for HTML the editor parses back in (a paste of its own image).
 * The query is dropped but for `up`, which turns back into leading `../`:
 * otherwise the DOM carries only a version's `?v=` or a retry's `?r=<n>`.
 */
export function fromDisplaySrc(src: string, base: string | undefined): string {
  if (!base || !src.startsWith(base)) return src;
  const names = (src.slice(base.length).split(/[?#]/)[0] ?? '')
    .split('/')
    .map((s) => decodeSafe(s));
  const up = Number(new URLSearchParams(climbQuery(src)).get(UP_PARAM) ?? 0);
  // The server's own bound (`MAX_IMAGE_CLIMB`): a pasted address may carry any number.
  const climb = Number.isInteger(up) && up > 0 && up <= 32 ? Array<string>(up).fill('..') : [];
  return [...climb, ...names].join('/');
}
