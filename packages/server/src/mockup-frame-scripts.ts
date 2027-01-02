/**
 * What the server writes into a served mock's or app's frame so that the
 * frame has nothing left to fetch from the board: the bridge, the speech
 * watch, and every board script and stylesheet the page names. Why it must
 * be inlined is `mockup-frame.ts`, which also writes the host page's script
 * with the helpers here.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SPEECH_WATCH_SCRIPT } from '@claude-workspaces/core/page-speech';
import { isWithinRoot } from './safe-path.ts';

export const escapeAttr = (v: string): string =>
  v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * A script's bytes, safe inside an inline `<script>`: nothing in them may end
 * the element early or switch the parser into its escaped states.
 */
export function inlineSafe(js: string): string {
  return js.replace(/<\/script/gi, '<\\/script').replace(/<!--/g, '<\\!--');
}

/** The bytes of one built widget asset, or null when that bundle is not built. */
export function readAsset(widgetDist: string | null, file: string): string | null {
  if (!widgetDist) return null;
  const p = join(widgetDist, file);
  return existsSync(p) ? readFileSync(p, 'utf8') : null;
}

const HEAD_OPEN = /<head\b[^>]*>/i;

/** One attribute's value off a tag, quoted either way or bare. */
export function attrOf(tag: string, name: string): string | null {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
  return m ? (m[1] ?? m[2] ?? m[3] ?? '') : null;
}

/**
 * Said to the host around the widget's own script, so a load report tells the
 * widget's share of the frame's time from the mock's (`reportMockLoad` in
 * `packages/widget/src/mock-host.ts`). The first is a script of its own: the
 * widget's bytes still arriving are the widget's time, and a stylesheet of
 * the mock's that holds scripts up is the mock's.
 */
export const WIDGET_START =
  '<script data-feedback-widget>parent.postMessage({cw:"widget-start"},"*")</script>';
export const WIDGET_END = '\n;parent.postMessage({cw:"widget-end"},"*")';

/** The widget's bundles at the root, by the file each one serves. */
const ROOT_WIDGET_FILES: Record<string, string> = {
  '/widget.iife.js': 'widget.iife.js',
  '/widget.js': 'widget.esm.js',
  '/widget.esm.js': 'widget.esm.js',
};

/**
 * The built file a board address names, when it is one this server serves
 * from a build and it is on the page's own host: `/app/…` from the app,
 * `/widget/…` and the root widget bundles from the widget. `ext` is the one
 * extension asked for. A path that decodes out of its build is not a file.
 */
function boardAssetOf(
  href: string,
  page: URL,
  ext: '.js' | '.css',
  roots: { app: string | null; widget: string | null },
): { file: string; widget: boolean } | null {
  let u: URL;
  try {
    u = new URL(href, page);
  } catch {
    return null;
  }
  if (u.host !== page.host || !u.pathname.endsWith(ext)) return null;
  const root = ROOT_WIDGET_FILES[u.pathname];
  if (root && roots.widget) return { file: join(roots.widget, root), widget: true };
  const under = u.pathname.startsWith('/app/')
    ? { dir: roots.app, rest: u.pathname.slice('/app/'.length), widget: false }
    : u.pathname.startsWith('/widget/')
      ? { dir: roots.widget, rest: u.pathname.slice('/widget/'.length), widget: true }
      : null;
  if (!under?.dir) return null;
  let file: string;
  try {
    file = join(under.dir, decodeURIComponent(under.rest));
  } catch {
    return null;
  }
  return isWithinRoot(under.dir, file) ? { file, widget: under.widget } : null;
}

function readText(file: string): string | null {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/**
 * A script element with its body, or a link tag, in one pass: a script's body
 * is consumed whole, so a tag written inside a script's text is never read as
 * one, and nothing written into the page is read again.
 */
const TAG = /<script\b((?:[^>"']|"[^"]*"|'[^']*')*)>[\s\S]*?<\/script\s*>|<link\b[^>]*>/gi;
const SRC_ATTR = /\ssrc\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i;
/** A module that loads others beside it by relative path: `import "./x.js"`, `import("./x.js")`. */
const RELATIVE_IMPORT = /(?:\bfrom|\bimport)\s*\(?\s*["'`]\.\.?\//;

/**
 * The frame's HTML with nothing left for it to fetch from the board: the
 * bridge and the speech watch first in the head, and every script and
 * stylesheet the page names on this board written into the page itself.
 *
 * The frame's own requests carry no cookie (see "Why the frame's scripts are
 * inlined" in `mockup-frame.ts`), so behind Cloudflare Access or a share session each one
 * comes back a sign-in redirect. A `<script src>` for the widget, a
 * `/widget/…` script or an `/app/…` script on this host becomes the same
 * element with its bytes in place of its `src`, keeping every other attribute
 * (`type="module"` and the live script's `data-*` included). The widget's own
 * get `data-feedback-widget`, the marker a round swap keeps rather than
 * re-runs (`packages/widget/src/mockup-live.ts`). An `/app/` stylesheet link
 * becomes a `<style>`, keeping its `media`.
 *
 * What stays a tag, and so fails behind a sign-in: anything on another host,
 * a file that is not in the build, and an `/app/` module that imports files
 * beside it by relative path — inlined, those imports would resolve against
 * the mock's address instead. The board's split bundles are the only such
 * files, and a mock has no use for them. Images and fonts are not touched.
 * Without either build the page goes out as it came, still sandboxed by the
 * policy header its caller sets.
 *
 * `nest` is an app page's token for framing its own pages, which the bridge
 * reads off its own tag. A nested page gets no speech watch and loses any
 * comment widget it names itself: the page around it has both.
 */
export function injectFrameScripts(
  html: string,
  page: URL,
  widgetDist: string | null,
  appDist: string | null,
  nest?: { token: string; nested: boolean },
): string {
  const roots = { app: appDist, widget: widgetDist };
  let out = html;
  const bridge = readAsset(widgetDist, 'mock-bridge.js');
  // The speech watch runs before the page's own scripts, so a line the page
  // speaks at load is told to the lead chat's mic too (`core/page-speech.ts`).
  const speech = `<script data-feedback-widget>${SPEECH_WATCH_SCRIPT}</script>`;
  const mark = nest ? ` data-cw-nest="${escapeAttr(nest.token)}"` : '';
  const tag =
    (bridge === null ? '' : `<script data-feedback-widget${mark}>${inlineSafe(bridge)}</script>`) +
    (nest?.nested ? '' : speech);
  out = HEAD_OPEN.test(out) ? out.replace(HEAD_OPEN, (m) => `${m}${tag}`) : `${tag}${out}`;
  return out.replace(TAG, (tag, attrs: string | undefined) =>
    attrs === undefined
      ? inlineStylesheet(tag, page, appDist)
      : inlineScript(tag, attrs, page, roots, nest?.nested === true),
  );
}

function inlineScript(
  tag: string,
  attrs: string,
  page: URL,
  roots: { app: string | null; widget: string | null },
  noWidget: boolean,
): string {
  const src = attrOf(`${attrs}>`, 'src');
  const asset = src === null ? null : boardAssetOf(src, page, '.js', roots);
  const js = asset ? readText(asset.file) : null;
  if (!asset || js === null) return tag;
  const isWidget = ROOT_WIDGET_FILES[new URL(src ?? '', page).pathname] !== undefined;
  if (noWidget && isWidget) return '';
  if (!asset.widget && RELATIVE_IMPORT.test(js)) return tag;
  const kept = attrs.replace(SRC_ATTR, '');
  const mark =
    asset.widget && !/\sdata-feedback-widget\b/i.test(kept) ? ' data-feedback-widget' : '';
  const script = `<script${mark}${kept}>${inlineSafe(js)}`;
  return isWidget ? `${WIDGET_START}${script}${WIDGET_END}</script>` : `${script}</script>`;
}

function inlineStylesheet(tag: string, page: URL, appDist: string | null): string {
  const rel = attrOf(tag, 'rel');
  const href = attrOf(tag, 'href');
  if (!rel || !href || !/(?:^|\s)stylesheet(?:\s|$)/i.test(rel)) return tag;
  const asset = boardAssetOf(href, page, '.css', { app: appDist, widget: null });
  const css = asset ? readText(asset.file) : null;
  if (!asset || css === null) return tag;
  const media = attrOf(tag, 'media');
  return (
    `<style data-cw-inlined="${escapeAttr(new URL(href, page).pathname)}"${media ? ` media="${escapeAttr(media)}"` : ''}>` +
    `${css.replace(/<\/style/gi, '<\\/style')}</style>`
  );
}
