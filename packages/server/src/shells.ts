import { readFileSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';
/**
 * Every HTML page this server renders itself, and the static serving under
 * them.
 *
 * Five shells and one file server. The shells — board, sign-in, landing,
 * project page, and the three "not found" pages — are what a browser gets
 * before any bundle runs, so each is a complete document with its own
 * `<style>`: nothing here may depend on an asset that has not loaded yet.
 * Everything dynamic renders client-side afterwards from the ydoc projection
 * and REST.
 *
 * They sit outside `createServer` because they always did — none of them
 * reads the closure. What they need is passed in: a `DocStore` and a
 * `TaskStore` for the landing page's inventory, an asset manifest so a shell
 * names the bundle that actually shipped, and the browser Sentry config so
 * the head tags exist or do not exist as one decision.
 *
 * The one rule that is not obvious: a shell is served `no-store`
 * (HTML_SHELL_HEADERS). Every shell names the asset URLs its page will load,
 * so it is the one document whose staleness cannot be recovered from — the
 * assets it names are content-addressed and cache forever, which is exactly
 * what makes a stale shell unrecoverable.
 *
 * Layer: HTTP. Imports services and domain, never a route.
 */
import { type DocType, escapeHtml } from '@claude-workspaces/core';
import {
  ASSET_MANIFEST_FILE,
  type AssetManifest,
  assetHref,
  isContentHashedAsset,
  parseAssetManifest,
  staticChunkClosure,
} from '@claude-workspaces/core/asset-manifest';
import { accountScript, accountSlot } from './account-slot.ts';
import { boardFirstReads } from './board-first-reads.ts';
import { type BrowserSentryConfig, sentryHeadTags } from './browser-sentry.ts';
import { BOARD_FEEDBACK_DOC_ID } from './doc-ids.ts';
import type { DocStore, WorkspaceDirNode, WorkspaceFileNode } from './doc-store.ts';
import { trackedNested } from './held-sizes.ts';
import { LANDING_NAV_CSS, landingSections, renderLandingNav } from './landing-nav.ts';
import { LANDING_REMOTE_CSS } from './landing-remote.ts';
import {
  LANDING_REVIEW_CSS,
  type LandingReview,
  agoText,
  renderReviewBar,
} from './landing-review.ts';
import type {
  LandingModel,
  LandingProjectLink,
  LandingWorkspaceInput,
  LandingWorkspaceRow,
} from './landing.ts';
import { isWithinRoot } from './safe-path.ts';
import { type BoardWorkspace, type TaskStore, isRetired } from './tasks.ts';
import { boardManifestPath } from './workspace-path.ts';

/** The content type a static file is served with, by extension. */
const CT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  // KaTeX's fonts (`/app/katex/fonts/`, fetched only once a doc shows an
  // equation). A browser loads a font served as octet-stream, but logs it.
  '.woff2': 'font/woff2',
  // Without this the manifest ships as application/octet-stream and the
  // browser declines to install it — which presents as "Add to Home Screen
  // makes a bookmark, not an app", with nothing in the console about why.
  '.webmanifest': 'application/manifest+json',
};

/**
 * Serve a file only if it really sits under `root`.
 *
 * `/app/*` and `/demos/*` build their path out of the request URL. Today
 * that is safe by accident rather than by design — `new URL()` collapses
 * `..` segments before we ever see the pathname — but nothing in this file
 * says so, and one future caller that decodes or rewrites a path would turn
 * a static route into an arbitrary-file read on a host that is now publicly
 * reachable. Assert the containment where the read happens.
 */
/**
 * What an HTML shell must be sent with.
 *
 * `no-store`, not `no-cache`. Every shell here names the asset URLs the page
 * will load, so it is the one document whose staleness cannot be recovered
 * from: a browser holding a shell from two deploys ago loads the bundles that
 * shell names and there is no later request in which to notice. `no-cache`
 * asks a browser to revalidate; `no-store` tells it there is nothing to
 * revalidate. The bug this replaced was a shell served with no cache
 * directives AT ALL, which makes it heuristically cacheable — the browser
 * picks its own lifetime.
 *
 * The cost is the shell itself on every navigation: about 1 KB gzipped, and
 * the assets it names still cache forever because they are content-addressed.
 *
 * The doc's and the board's are also kept by the app's service worker, which
 * these headers do not govern: it answers from its copy at once and asks for
 * the page beside it, which is that later request in which to notice
 * (core's `kept-shell.ts`).
 */
export const HTML_SHELL_HEADERS: Record<string, string> = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  // Lets the page's own scripts use the JS Self-Profiling API, which is what
  // Sentry's browser profiler samples from (sentry-boot.ts). Sent whether or
  // not a DSN is configured: it grants the document nothing but a capability
  // its own code may call, and a header that varies with config is one more
  // thing to get wrong on the one deploy that matters.
  'document-policy': 'js-profiling',
};

/**
 * The caching policy for one file under `/app/`.
 *
 * Three answers, and the middle one is the fix:
 *
 *   • `BUILD_INFO.txt` — `no-store`. The whole stale check reads this to learn
 *     the truth; a cached copy of it is the check lying to itself.
 *   • a content-addressed name — a year, `immutable`. Safe by construction:
 *     the name is a hash of the bytes, so these bytes at this URL can never
 *     become something else. This is what lets the shell stop depending on a
 *     browser's willingness to revalidate.
 *   • everything else — `no-cache`, as before. That is the plain-named copies
 *     kept for shells cached before the hashing landed, and it is exactly the
 *     policy whose weakness this change routes around rather than trusts.
 */
export function appCacheControl(fileName: string): string {
  if (fileName === 'BUILD_INFO.txt') return 'no-store';
  if (isContentHashedAsset(fileName)) return 'public, max-age=31536000, immutable';
  return 'no-cache';
}

/**
 * The built asset manifest, read fresh on every shell render.
 *
 * Deliberately NOT cached, and not read once at startup. `bun run dev`
 * rebuilds the client under a running server, and a deploy republishes the
 * release directory beneath it — a remembered manifest would name hashes that
 * no longer exist, which is a 404 on the bundle rather than merely a stale
 * one. Caching it on mtime is the obvious repair and the wrong one: two
 * rebuilds inside a millisecond report the same mtime. This is a few hundred
 * bytes read on page NAVIGATIONS only, never on an asset request.
 *
 * Absent or unreadable answers `{}`, and every caller then falls back to the
 * permanent names, which the build still emits.
 */
export function readAppAssetManifest(dist: string | null): AssetManifest {
  if (!dist) return {};
  try {
    return parseAssetManifest(readFileSync(join(dist, ASSET_MANIFEST_FILE), 'utf8'));
  } catch {
    return {};
  }
}

/** An entry's static chunk closure, by the entry's content-addressed name. */
const entryPreloadCache = trackedNested('shells.entryPreloadCache', new Map<string, string[]>());

/**
 * The chunks a page's entry imports statically, for `modulepreload` links:
 * Home's (`landing.js`) and the board's (`board.js`).
 *
 * Both bundles are split (their widget and lead chat load lazily), so the
 * entry is a loader that imports shared chunks, and the browser learned
 * their names only after the entry had arrived: three requests in series —
 * the page, the entry, the chunks — before the page's script ran. Named in
 * the shell, the chunks download beside the entry. Cached by the entry's
 * content-addressed name, which changes whenever its imports could; an
 * unhashed name (a dist from before the manifest) is read every time.
 */
export function entryModulePreloads(
  dist: string | null,
  assets: AssetManifest,
  entryName: 'landing.js' | 'board.js',
): string[] {
  const entry = assets[entryName];
  if (!dist || !entry) return [];
  const cached = entryPreloadCache.get(entry);
  if (cached) return cached;
  const read = (name: string): string | null => {
    try {
      return readFileSync(join(dist, name), 'utf8');
    } catch {
      return null;
    }
  };
  const chunks = staticChunkClosure(entry, read);
  if (isContentHashedAsset(entry)) entryPreloadCache.set(entry, chunks);
  return chunks;
}

export function serveStaticUnder(root: string, p: string, cacheControl?: string): Response | null {
  // isWithinRoot realpaths both sides: `path.resolve` is purely LEXICAL, so a
  // symlink inside the root pointing anywhere on disk sails straight through a
  // string-prefix check. `demos/` in particular is a directory of Bryan's own
  // files, where a convenience symlink is entirely plausible. It answers
  // closed for a missing file or a dangling link — nothing to serve either way.
  if (!isWithinRoot(root, p)) return null;
  return serveStatic(p, cacheControl);
}

/** The read errors that mean "nothing to serve here" rather than a fault. */
const NOT_SERVABLE = new Set(['ENOENT', 'ENOTDIR', 'EISDIR']);

/**
 * A regular file's bytes, or null. An existence check let a directory through
 * — a GET on `/widget/` read the widget root itself, threw EISDIR and
 * answered 500. The stat and the read are two calls, so a path swapped
 * between them is still possible; the catch turns that race into the same
 * null rather than a throw. Anything else (EACCES, EIO) is a real fault and
 * still throws.
 */
function readRegularFile(p: string) {
  try {
    return statSync(p).isFile() ? readFileSync(p) : null;
  } catch (err) {
    if (NOT_SERVABLE.has((err as NodeJS.ErrnoException).code ?? '')) return null;
    throw err;
  }
}

/** `read` answers the bytes, or null for nothing to serve; a mock passes its
 *  guarded reader (`readMockupBytes`). */
export function serveStatic(
  p: string,
  cacheControl?: string,
  read: (p: string) => Uint8Array<ArrayBuffer> | null = readRegularFile,
): Response | null {
  const buf = read(p);
  if (!buf) return null;
  const ct = CT[extname(p).toLowerCase()] ?? 'application/octet-stream';
  return new Response(buf, {
    headers: {
      'content-type': ct,
      // `no-cache` is kept: this fleet redeploys often and a browser quietly
      // running last week's bundle is the worse failure. What it means is
      // "revalidate before use", NOT "do not store" — but a revalidation needs
      // a validator, and there was none here, so the only answer the server
      // could give was the whole file again. Every board load re-sent every
      // byte of its CSS, its app bundle and the widget. The etag below is what
      // turns that into a 304.
      //
      // A caller may override it — `/app/` does, because a content-addressed
      // name earns a year and `BUILD_INFO.txt` earns none. `no-cache` stays
      // the default for every root that is NOT content-addressed.
      'cache-control': cacheControl ?? 'no-cache',
      // Hashed from the CONTENT rather than from mtime+size. A redeploy writes
      // these files fresh, so mtime moves on every deploy whether or not the
      // bytes did — which would throw away the cache precisely when nothing
      // changed. Content-derived, an unchanged bundle keeps its tag across
      // deploys and a changed one cannot keep it. Bun's hash is not
      // cryptographic and does not need to be: this answers "same bytes?",
      // and nothing downstream trusts it for anything else.
      etag: `"${Bun.hash(buf).toString(16)}"`,
    },
  });
}

export function renderMockupNotFound(docId: string): string {
  const safe = escape(shortAddress(docId));
  return renderNotFoundPage({
    title: 'Mockup not found',
    heading: 'Mockup not found',
    body: `${SERVER_IS_UP}
      <p>No mockup is bound to <code>${safe}</code>. Its source file can also
      be unreadable. An agent binds a mockup with
      <code>attach_mockup</code> and an absolute path to an HTML file.</p>
      <p>Ask the agent who sent this link to call
      <code>attach_mockup(docId, sourceHtmlPath)</code>. Then refresh this
      page.</p>
      <p class="quiet"><a href="/">All workspaces</a>.</p>`,
  });
}

/** An app address with no app bound to it (`routes/apps.ts`). */
export function renderAppNotFound(docId: string): string {
  const safe = escape(shortAddress(docId));
  return renderNotFoundPage({
    title: 'App not found',
    heading: 'App not found',
    body: `${SERVER_IS_UP}
      <p>No dev server is attached as <code>${safe}</code>. An agent attaches
      one with <code>attach_app</code> and its loopback address.</p>
      <p class="quiet"><a href="/">All workspaces</a>.</p>`,
  });
}

/**
 * The board page shell (§3.9). Tab title is `<workspace> · Workspaces` — the
 * browser tab is a workspace switcher, so the WORKSPACE leads and the product
 * name trails, where truncation can take it. (`board-app.ts` extends the same
 * title with the open pane once the bundle runs.) Everything dynamic renders
 * client-side from the ws:<id> ydoc projection + REST; the shell only names
 * the workspace and loads the bundle.
 *
 * `feedback` embeds the comment widget, pointed at ONE well-known doc
 * (`BOARD_FEEDBACK_DOC_ID`) rather than at a per-workspace one — feedback about
 * the board UI is about the product, not about the workspace you happened to be
 * standing in, so it should reach the same place from every board. The widget
 * auto-captures `location` as the anchor url, so the comment already says
 * which board it came from; `view` adds the workspace NAME so the thread reads
 * without anyone resolving an id.
 *
 * `identity-scope="host"` is what makes the feedback ATTRIBUTED. The widget
 * normally keeps its identity under a `cfw:` prefix so it cannot touch a
 * third-party host page's storage — but this page is ours, and the board has
 * already asked the reader their name (`ensureUserIdentity`, unprefixed keys).
 * Without this attribute the same page holds two identities for one human: the
 * presence strip greets the reader by the name they gave, while every comment
 * the widget posts from that same page is signed "Anonymous <animal>".
 * Observed in a browser on 2026-08-17.
 *
 * Declarative `<claude-feedback-widget>` rather than `FeedbackWidget.init` on
 * purpose: the element upgrades whenever its definition arrives and reads its
 * own attributes.
 *
 * No `<script src="/widget.esm.js">` beside it. That bundle is for OTHER
 * people's pages and carries its own copy of Yjs; loaded next to `board.js`
 * it made two copies on one page, and every board load logged "Yjs was
 * already imported". `bootBoard` sees this element and imports the widget
 * into the board's own bundle, so both share one Yjs.
 *
 * `workspace-id` is THIS board, not a home for the feedback doc: the doc
 * belongs to every board (see `workspacesOfMember`), so the address it is
 * reached at is whichever board the reader is standing on. The widget refuses
 * to run without one, which is why it cannot be left off here.
 */
export function renderBoardShell(
  workspaceId: string,
  name: string,
  opts: {
    feedback: boolean;
    /**
     * Is the reader a share or collaboration visitor rather than the owner?
     *
     * One bit, and it exists for one thing the bundle cannot work out for
     * itself: on a share hostname there is no "all workspaces" page to go
     * back to — `/` is out of scope and answers a JSON refusal — so the back
     * arrow has no destination and `buildShell` leaves it out. The server is
     * the only side that knows which hostname class served this page, so it
     * has to be told rather than sniffed.
     *
     * Deliberately NOT a general "am I a visitor" channel for the client:
     * every access decision is made server-side, per request, and a bit in
     * the HTML is a hint about what to paint, never a permission.
     */
    visitor?: boolean;
    /**
     * The visitor's door lists their boards at `/`, and this is the address
     * Access verified for them. Stamped so the shell keeps the back arrow and
     * says who is signed in — a hint about what to paint, like `visitor`.
     */
    visitorHome?: { signedInAs: string } | null;
    sentry?: BrowserSentryConfig | null;
    assets?: AssetManifest;
    /** The entry's static chunks, preloaded (`entryModulePreloads`). */
    preloadChunks?: string[];
  } = {
    feedback: false,
  },
): string {
  // Content-addressed URLs for the three files this shell names. Without a
  // manifest (an unbuilt dist, or one from before hashing landed) these fall
  // back to the plain names, which is exactly what the shell said before.
  const assets = opts.assets ?? {};
  const boardJs = assetHref(assets, 'board.js');
  const stylesCss = assetHref(assets, 'styles.css');
  const boardCss = assetHref(assets, 'board.css');
  const settingsCss = assetHref(assets, 'settings.css');
  const tokensCss = assetHref(assets, 'tokens.css');
  const preloads = (opts.preloadChunks ?? [])
    .map((c) => `\n    <link rel="modulepreload" href="/app/${escape(c)}">`)
    .join('');
  const safeName = escape(name);
  const safeId = escape(workspaceId);
  const sentryTags = sentryHeadTags(opts.sentry ?? null, 'board', assets);
  const manifestHref = opts.visitor ? boardManifestPath(workspaceId) : '/manifest.webmanifest';
  const sentryMeta = sentryTags ? `\n    ${sentryTags}` : '';
  const home = opts.visitor ? opts.visitorHome : null;
  const visitorAttrs = opts.visitor
    ? ` data-visitor="1"${home ? ` data-visitor-home="1" data-signed-in-as="${escape(home.signedInAs)}"` : ''}`
    : '';
  // Deliberately NOT rendered for a share visitor. Every peer on a Yjs doc
  // syncs the whole doc, so one shared feedback doc would hand every board
  // visitor every other workspace's feedback threads — including the board
  // paths and quoted UI text they were anchored to. Same lesson as the
  // DocMeta sidecar: a field that must not reach a visitor cannot live in a
  // CRDT they sync. Keeping the widget off their page keeps them off the doc.
  const widget = opts.feedback
    ? `
    <claude-feedback-widget workspace-id="${safeId}" doc-id="${escape(BOARD_FEEDBACK_DOC_ID)}" view="${safeName}" identity-scope="host"></claude-feedback-widget>`
    : '';
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, maximum-scale=1" />
    <title>${safeName ? `${safeName} · ` : ''}Workspaces</title>
    <!-- Two shells, two copies. Kept in step with packages/workspaces-app/index.html
         on purpose: an install started from the board and one started from
         an attachment have to produce the same web app, and on iOS the Home
         Screen install is what makes push available at all.
         A VISITOR's shell links the board's own manifest instead
         (routes/workspace-manifest.ts): on a share hostname the root
         manifest's start page is out of scope, so the app they installed
         would open on a refusal. -->
    <link rel="manifest" href="${manifestHref}" />
    <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
    <meta name="theme-color" content="#2e7dd7" />${sentryMeta}
    ${boardFirstReads(workspaceId)}${preloads}
    <!-- The board's own rules load FIRST, and the order is load-bearing. The
         board block sat about a twelfth of the way into styles.css, so most of
         that file came AFTER it and won every equal-specificity tie. Loading
         board.css last reverses ~30 of those; loading it first reverses one,
         which a .board-topbar .back-link:hover rule in board.css now pins. -->
    <link rel="stylesheet" href="${boardCss}" />
    <link rel="stylesheet" href="${stylesCss}" />
    <!-- The settings page's own rules, in the position they hold on
         /settings/prompts — after styles.css, before the Open Props remap.
         The board reaches them because its settings page IS that page's
         chrome (board/board-settings-view.ts); one stylesheet, so the two
         cannot drift into two designs. -->
    <link rel="stylesheet" href="${settingsCss}" />
    <!-- Open Props trial layer — after styles.css on purpose; see
         packages/workspaces-app/index.html. -->
    <link rel="stylesheet" href="${tokensCss}" />
  </head>
  <body class="board-body">
    <div id="board-root" data-workspace-id="${safeId}"${visitorAttrs}></div>
    <script type="module" src="${boardJs}"></script>${widget}
  </body>
</html>`;
}

/**
 * The sign-in page shell. Same pattern as the board shell — server-rendered so
 * the route answers whether or not the app bundle is built, all behavior in
 * the bundle (`/app/signin.js`), the app's own stylesheet so the page looks
 * like the product it signs you into.
 */
export function renderSigninShell(
  sentry: BrowserSentryConfig | null,
  assets: AssetManifest = {},
): string {
  const sentryTags = sentryHeadTags(sentry, 'signin', assets);
  const sentryMeta = sentryTags ? `\n    ${sentryTags}` : '';
  const signinJs = assetHref(assets, 'signin.js');
  const stylesCss = assetHref(assets, 'styles.css');
  const signinCss = assetHref(assets, 'signin.css');
  const tokensCss = assetHref(assets, 'tokens.css');
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, maximum-scale=1" />
    <title>Sign in · Fryanpan Workspaces</title>
    <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
    <meta name="theme-color" content="#2e7dd7" />${sentryMeta}
    <link rel="stylesheet" href="${stylesCss}" />
    <!-- The page's own rules, between the two for the same reason the board's
         are: this is where they sat inside styles.css. -->
    <link rel="stylesheet" href="${signinCss}" />
    <link rel="stylesheet" href="${tokensCss}" />
  </head>
  <body class="signin-body">
    <div id="signin-root"></div>
    <script type="module" src="${signinJs}"></script>
  </body>
</html>`;
}

/**
 * The settings page's shell — `/settings/prompts` and `/settings/prompts/<id>`.
 *
 * Server-rendered like the board's and the sign-in page's, so the address
 * answers whether or not the app bundle has been built, and every behaviour
 * lives in `/app/settings.js`.
 *
 * It names no board and carries no state: which board the reader came from
 * rides on `?ws=` and is read by the bundle, because it is context for the
 * rail's links rather than anything this server decides. Same reason the
 * board shell hands over only an id and a name.
 */
export function renderSettingsShell(
  sentry: BrowserSentryConfig | null,
  assets: AssetManifest = {},
): string {
  const sentryTags = sentryHeadTags(sentry, 'settings', assets);
  const sentryMeta = sentryTags ? `\n    ${sentryTags}` : '';
  const settingsJs = assetHref(assets, 'settings.js');
  const stylesCss = assetHref(assets, 'styles.css');
  const settingsCss = assetHref(assets, 'settings.css');
  const tokensCss = assetHref(assets, 'tokens.css');
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, maximum-scale=1" />
    <title>Prompts · Settings</title>
    <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
    <meta name="theme-color" content="#2e7dd7" />${sentryMeta}
    <link rel="stylesheet" href="${stylesCss}" />
    <!-- The page's own rules between the two, exactly where the board's and
         the sign-in page's sit: after the shared tokens they read, before the
         Open Props remap. -->
    <link rel="stylesheet" href="${settingsCss}" />
    <link rel="stylesheet" href="${tokensCss}" />
    ${accountScript(assets)}
  </head>
  <body class="settings-body">
    <div id="settings-root"></div>
    <script type="module" src="${settingsJs}"></script>
  </body>
</html>`;
}

/**
 * The access page (`/access`): who can reach every board, and the changes
 * agents proposed. The settings page's frame and bundle, with the board's
 * stylesheet ahead of it in the board's own order, because each board's list
 * is the board settings' "Who has access" rows and each proposal is the
 * board's decision card. The behaviour is `/app/settings.js`.
 */
export function renderAccessShell(
  sentry: BrowserSentryConfig | null,
  assets: AssetManifest = {},
  title = 'Who has access',
): string {
  const sentryTags = sentryHeadTags(sentry, 'settings', assets);
  const sentryMeta = sentryTags ? `\n    ${sentryTags}` : '';
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, maximum-scale=1" />
    <title>${escapeHtml(title)} · Settings</title>
    <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
    <meta name="theme-color" content="#2e7dd7" />${sentryMeta}
    <link rel="stylesheet" href="${assetHref(assets, 'board.css')}" />
    <link rel="stylesheet" href="${assetHref(assets, 'styles.css')}" />
    <link rel="stylesheet" href="${assetHref(assets, 'settings.css')}" />
    <link rel="stylesheet" href="${assetHref(assets, 'tokens.css')}" />
    ${accountScript(assets)}
  </head>
  <body class="settings-body access-body">
    <div id="settings-root"></div>
    <script type="module" src="${assetHref(assets, 'settings.js')}"></script>
  </body>
</html>`;
}

/**
 * The cross-board review page (`/review`): every open item on every board,
 * one card at a time, top project first. The board's stylesheets in the
 * board's order and the board's frame — topbar, rail, Home column — because
 * the card IS the board's walkthrough card; all the behaviour is
 * `/app/reviews.js`, which reads `/api/review-queue` and fills the rail.
 */
export function renderReviewsShell(
  sentry: BrowserSentryConfig | null,
  assets: AssetManifest = {},
): string {
  const sentryTags = sentryHeadTags(sentry, 'board', assets);
  const sentryMeta = sentryTags ? `\n    ${sentryTags}` : '';
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, maximum-scale=1" />
    <title>Review · Workspaces</title>
    <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
    <meta name="theme-color" content="#2e7dd7" />${sentryMeta}
    <link rel="stylesheet" href="${assetHref(assets, 'board.css')}" />
    <link rel="stylesheet" href="${assetHref(assets, 'styles.css')}" />
    <link rel="stylesheet" href="${assetHref(assets, 'tokens.css')}" />
    ${accountScript(assets)}
  </head>
  <body class="board-body reviews-body">
    <div id="board-root">
      <header class="board-topbar" data-top-bar>
        <a class="back-link" href="/" title="All workspaces" aria-label="All workspaces">←</a>
        <span class="board-ws-name"><span class="board-ws-name-text" id="board-ws-name-text">Workspaces</span></span>
        <div class="board-cluster">${accountSlot()}</div>
      </header>
      <div class="board-main board-main--home" id="board-main">
        <nav id="board-nav" class="board-nav" aria-label="Workspace pages"></nav>
        <section id="board-home" class="board-home"><div id="board-walkthrough" class="board-walkthrough"></div></section>
      </div>
    </div>
    <div id="board-toast" class="board-toast hidden"></div>
    <script type="module" src="${assetHref(assets, 'reviews.js')}"></script>
  </body>
</html>`;
}

/**
 * The voice page (`/voice?agent=<id>`): one talk button and the agents it can
 * reach. The board's stylesheets in the board's order, because the reply
 * panel and the mic are the board's; the behaviour is `/app/voice-page.js`.
 */
export function renderVoiceShell(
  sentry: BrowserSentryConfig | null,
  assets: AssetManifest = {},
): string {
  const sentryTags = sentryHeadTags(sentry, 'board', assets);
  const sentryMeta = sentryTags ? `\n    ${sentryTags}` : '';
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, maximum-scale=1" />
    <title>Voice · Workspaces</title>
    <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
    <meta name="theme-color" content="#2e7dd7" />${sentryMeta}
    <link rel="stylesheet" href="${assetHref(assets, 'board.css')}" />
    <link rel="stylesheet" href="${assetHref(assets, 'styles.css')}" />
    <link rel="stylesheet" href="${assetHref(assets, 'tokens.css')}" />
    ${accountScript(assets)}
  </head>
  <body class="board-body voice-body">
    <header class="board-topbar" data-top-bar>
      <a class="back-link" href="/" title="All workspaces" aria-label="All workspaces">←</a>
      <span class="board-ws-name"><span class="board-ws-name-text">Voice</span></span>
      <div class="board-cluster"><span id="voice-connect-slot" class="voice-connect-slot"></span>${accountSlot()}</div>
    </header>
    <main class="voice-main">
      <p id="voice-line" class="voice-line" aria-live="polite">Loading your agents…</p>
      <button id="voice-talk" class="voice-talk" type="button" disabled>Talk</button>
      <div id="voice-agents" class="voice-agents" role="radiogroup" aria-label="Agent"></div>
    </main>
    <div id="board-toast" class="board-toast hidden"></div>
    <script type="module" src="${assetHref(assets, 'voice-page.js')}"></script>
  </body>
</html>`;
}

/**
 * The page shell every not-found page in this file renders into.
 *
 * ONE shell rather than four near-copies, because the four are one message:
 * the server answered, and the address did not. A reader who cannot tell
 * those apart reports the wrong fault — Chrome renders a bodyless 404 as
 * ERR_INVALID_RESPONSE, which reads as the server being down, and the whole
 * point of this page is that it does not.
 *
 * It links the app's own stylesheets AND carries a complete `<style>` of its
 * own, in that order. The links give the page the product's palette and type
 * so it reads as part of the app; the inline block comes after them and wins
 * every rule that matters, which is what keeps this page readable when the
 * client bundle has not been built (a staging box, a fresh clone) and the two
 * links 404. `styles.css` is an app-SHELL stylesheet — it pins `body` to the
 * viewport with `overflow: hidden` — so the block below restates the page
 * box rather than inheriting it, or a phone-width reader could not scroll to
 * the link out.
 *
 * The plain asset names are deliberate: an unhashed `/app/styles.css` is
 * still emitted by the build, and a not-found page has no manifest to read.
 */
export function renderNotFoundPage(opts: {
  /** The `<title>`, without the product suffix. */
  title: string;
  /** The `<h1>`. */
  heading: string;
  /** The body, already escaped. */
  body: string;
  /** More of the `<head>` after the base block — a page's own style or
   *  script. Trusted markup, never built from a request. */
  head?: string;
}): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
    <title>${escape(opts.title)} · Workspaces</title>
    <link rel="stylesheet" href="/app/styles.css" />
    <link rel="stylesheet" href="/app/tokens.css" />
    <style>
      body.notfound-body {
        margin: 0;
        padding: 48px 20px;
        height: auto;
        overflow: auto;
        background: var(--bg, #ffffff);
        color: var(--fg, #1b1f23);
        font-family: var(--sans, -apple-system, BlinkMacSystemFont, system-ui, sans-serif);
        font-size: 15px;
        line-height: 1.55;
      }
      .notfound-body main { max-width: 34rem; margin: 0 auto; }
      .notfound-body h1 { font-size: 22px; margin: 0 0 16px; }
      .notfound-body p { margin: 0 0 12px; }
      .notfound-body a { color: var(--accent, #2e7dd7); }
      .notfound-body code {
        background: var(--cw-code-bg, rgba(127, 127, 127, 0.14));
        border-radius: 3px;
        padding: 1px 5px;
        font-size: 90%;
        word-break: break-all;
      }
      .notfound-body .quiet { color: var(--fg-muted, #6e7781); font-size: 13px; }
    </style>${opts.head ?? ''}
  </head>
  <body class="notfound-body">
    <main>
      <h1>${escape(opts.heading)}</h1>
${opts.body}
    </main>
  </body>
</html>`;
}

/**
 * The sentence every one of these pages leads with.
 *
 * It is the task: a reader must be able to tell a wrong link from a dead
 * server, so the page says which one this is before it says anything else.
 */
const SERVER_IS_UP = '<p>The server is running. The address in this link is wrong.</p>';

/** How long an echoed address may be. A link is pasted, not typed, and a very
 *  long one would push the way out off the page — the link back is the point
 *  of the page. Escaped either way; this only bounds the length. */
function shortAddress(raw: string): string {
  return raw.length > 120 ? `${raw.slice(0, 120)}…` : raw;
}

/**
 * The address a not-found page echoes: the path and query the browser asked
 * for, exactly as it arrived. The whole address rather than the part after
 * the board — "review/r-1" or "[url]" alone did not tell the reader, or the
 * agent they reported it to, which link it was. Not decoded, so a
 * percent-escaped `<` stays escaped text.
 */
export function askedAddress(url: { pathname: string; search: string }): string {
  return `${url.pathname}${url.search}`;
}

/** `asked` is the whole address the browser asked for (`askedAddress`);
 *  without it the page names the board id alone, as it always did. */
export function renderBoardNotFound(workspaceId: string, asked?: string): string {
  const safe = escape(shortAddress(asked ?? workspaceId));
  return renderNotFoundPage({
    title: 'Workspace not found',
    heading: 'Workspace not found',
    body: `${SERVER_IS_UP}
      <p>No board answers to <code>${safe}</code>. The board may be deleted.
      The link may name the wrong board.</p>
      <p><a href="/">Go to the workspace list</a> and open the board from
      there.</p>
      <p class="quiet">Report this link to the person who sent it.</p>`,
  });
}

/**
 * Nothing on this board answers to that address — rendered for the BROWSER
 * that asked, with the board itself as the way out.
 *
 * One renderer for every member address under a board a person can open: a
 * doc id that is on another board, a task id that has been archived away, a
 * verb nothing serves. The board link is the point of it. The page a reader
 * wanted is one tap away, and a not-found page whose only link is the server
 * root sends them back through a list to find a board they were already on.
 */
export function renderBoardMemberNotFound(workspaceId: string, asked: string): string {
  const href = escape(`/workspaces/${encodeURIComponent(workspaceId)}`);
  // No board id printed beside the link. The link carries it, and a reader
  // cannot do anything with the id that the link does not already do — what
  // the page owes them is the way out, not the metadata.
  //
  // And no guess at WHY the address is dead. "It may have been archived, or
  // it may belong to a different board" is speculation the board itself
  // answers one tap away, and it pushes the link further down the page.
  return renderNotFoundPage({
    title: 'Page not found',
    heading: 'Page not found',
    body: `${SERVER_IS_UP}
      <p>Nothing on this board answers to
      <code>${escape(shortAddress(asked))}</code>.</p>
      <p><a href="${href}">Open the board</a> and look for the page there.</p>
      <p class="quiet">Report this link to the person who sent it.
      <a href="/">All workspaces</a>.</p>`,
  });
}

export function renderReviewNotFound(docId: string): string {
  const safe = escape(shortAddress(docId));
  return renderNotFoundPage({
    title: 'Doc not found',
    heading: 'Doc not found',
    body: `${SERVER_IS_UP}
      <p>No attachment exists for <code>${safe}</code>. An agent creates a
      markdown attachment with <code>POST /workspaces/&lt;ws&gt;/docs</code>
      and a <code>sourceUrl</code> that points at a markdown file on disk.</p>
      <p>Ask the agent who sent this link to create the doc. Then refresh this
      page.</p>
      <p class="quiet"><a href="/">All workspaces</a>.</p>`,
  });
}

// --- Landing page: active workspaces; per-project artifact pages on demand ---
//
// `/` is a list of active workspaces to open up — see the header of
// `landing.ts` for what that sentence is quoting and what it deliberately
// leaves out. The project → artifacts model below serves `/projects/<owner>`,
// the on-demand index of attachments. It groups by PROJECT (the creating
// agent's cwd = doc.owner; 'ungrouped' when absent), and within a project
// lists ARTIFACTS. An artifact is one of:
//   - a workspace (bound folder/worktree; docs sharing a workspaceId) →
//     one expandable row with a rolled-up open-count badge and a nested file
//     list, each file linking to its reviewUrl
//   - a single markdown file, a code file, a mockup, or a dev server
// Each artifact carries its open-comment count and a kind glyph/label.

type ArtifactKind = 'workspace' | 'markdown' | 'code' | 'diff' | 'mockup';

interface LandingFile {
  name: string;
  reviewUrl?: string;
  openCount: number;
}

interface LandingArtifact {
  kind: ArtifactKind;
  /** Display name (file basename, workspace title, or docId fallback). */
  name: string;
  /** docId for standalone artifacts; workspaceId for workspaces. */
  id: string;
  reviewUrl?: string;
  openCount: number;
  threadCount: number;
  lastActivity: number;
  /** Nested file list (workspace artifacts only). */
  files?: LandingFile[];
}

// Glyph + human label per artifact kind. The glyph keeps the kinds visually
// distinct at a glance; the label disambiguates for screen readers / clarity.
const ARTIFACT_KIND: Record<ArtifactKind, { glyph: string; label: string }> = {
  workspace: { glyph: '📁', label: 'folder' },
  markdown: { glyph: '📄', label: 'markdown' },
  code: { glyph: '⟨⟩', label: 'code' },
  diff: { glyph: '±', label: 'diff' },
  mockup: { glyph: '🖼', label: 'mockup' },
};

function flattenTreeFileNodes(node: WorkspaceDirNode | WorkspaceFileNode): WorkspaceFileNode[] {
  if (node.type === 'file') return [node];
  return node.children.flatMap(flattenTreeFileNodes);
}

/** Flatten a workspace tree into a sorted file list for the landing nesting. */
function flattenWorkspaceFiles(node: WorkspaceDirNode | WorkspaceFileNode): LandingFile[] {
  if (node.type === 'file') {
    return [{ name: node.relPath, reviewUrl: node.reviewUrl, openCount: node.openCount }];
  }
  return node.children.flatMap(flattenWorkspaceFiles);
}

/** The newest real event on one board — see `collectLandingWorkspaces`. The
 *  cross-board review ranks unplanned projects by the same reading. */
export function boardLastActivity(
  docStore: DocStore,
  taskStore: TaskStore,
  ws: BoardWorkspace,
): number {
  let last = ws.createdAt;
  // Archived rows included: archiving IS activity on this board, and a
  // reading that dropped the row afterwards would step the timestamp
  // backwards the moment somebody tidied up.
  // The comment half comes off each body's index row, never its thread map:
  // this runs for every row on every board each time Home renders, and a
  // thread read here loaded the whole history back into memory after every
  // idle sweep.
  for (const task of taskStore.listTasks(ws.id, { includeArchived: true })) {
    if (task.updatedAt > last) last = task.updatedAt;
    const commented = docStore.newestThreadActivity(`task:${task.id}`);
    if (commented > last) last = commented;
  }
  return last;
}

/**
 * The `/` model's inputs, computed from the live stores.
 *
 * `lastActivity` is the newest REAL event on the board: a task mutation
 * (`task.updatedAt` — bumped by every transition, assignment, evidence and
 * body rewrite), a comment on a task's discussion (`thread.lastActivity` on
 * the `task:<id>` doc), or the board's creation. Deliberately
 * NOT `meta.lastActivityAt`, which is the `.ydoc` mtime wearing an activity
 * label — see rule 1 in the header of `landing.ts`.
 */
export function collectLandingWorkspaces(
  docStore: DocStore,
  taskStore: TaskStore,
): LandingWorkspaceInput[] {
  // A retired board contributes nothing to the review bar either — the
  // cross-board queue reads live boards only (cross-review.ts).
  return taskStore.listWorkspaces().map((ws) => ({
    id: ws.id,
    name: ws.name,
    lastActivity: boardLastActivity(docStore, taskStore, ws),
    ...(isRetired(ws) ? { retired: true } : {}),
  }));
}

/** Every project owner that has at least one attachment — the links behind
 *  the attachments fold. Names only; the artifacts stay on the project page. */
export function collectLandingProjects(
  docStore: DocStore,
): Array<{ owner: string; label: string }> {
  const owners = new Set<string>();
  for (const meta of docStore.list()) {
    // Infrastructure, not attachment content: the shared hub-feedback doc exists
    // on every install from startup, and `ws:`/`task:` docs are surfaces the
    // server owns for the boards the page already lists.
    if (meta.docId === BOARD_FEEDBACK_DOC_ID) continue;
    if (meta.docId.startsWith('ws:') || meta.docId.startsWith('task:')) continue;
    owners.add(meta.owner || 'ungrouped');
  }
  return Array.from(owners, (owner) => ({ owner, label: projectLabel(owner) }));
}

/**
 * One project's artifacts, built only when somebody opens that project.
 *
 * This is the old whole-server index, narrowed to a single owner: the same
 * rollup of workspace members into one expandable row, the same per-artifact
 * open counts. What changed is WHEN it runs — `buildWorkspaceTree` per
 * workspace and a nested file list per artifact was the bulk of both the 910
 * KB and the per-request work on a page that mostly nobody scrolled.
 */
export function buildProjectArtifacts(
  docStore: DocStore,
  decorate: <T extends { docId: string; type: DocType; sourceUrl?: string }>(
    meta: T,
  ) => T & { reviewUrl?: string },
  owner: string,
): LandingArtifact[] {
  const workspaceArtifacts = new Map<string, LandingArtifact>();
  const artifacts: LandingArtifact[] = [];

  for (const meta of docStore.list()) {
    if (meta.docId === BOARD_FEEDBACK_DOC_ID) continue;
    if (meta.docId.startsWith('ws:') || meta.docId.startsWith('task:')) continue;
    if ((meta.owner || 'ungrouped') !== owner) continue;

    // Both from the doc's index row rather than its thread map — same
    // numbers, without decoding every doc this owner has on every render.
    const openCount = docStore.catalog.threadCounts(meta.docId).open;
    // Thread activity, never `meta.lastActivityAt` — see the header note in
    // landing.ts. That field is the `.ydoc` mtime and a snapshot rewrite
    // refreshes it, so it ranks by persistence noise.
    const lastActivity = docStore.catalog.lastThreadActivity(meta.docId);

    if (meta.workspaceId) {
      let art = workspaceArtifacts.get(meta.workspaceId);
      if (!art) {
        const tree = docStore.workspaces.buildWorkspaceTree(meta.workspaceId);
        const files = flattenWorkspaceFiles(tree.tree);
        // Clicking the workspace opens its entry file directly (the biggest
        // change for a diff review, first file otherwise); expansion is a
        // separate affordance in the renderer.
        const treeFiles = flattenTreeFileNodes(tree.tree);
        const entry = treeFiles.reduce(
          (best, f) =>
            (f.diffAdditions ?? 0) + (f.diffDeletions ?? 0) >
            (best?.diffAdditions ?? 0) + (best?.diffDeletions ?? 0)
              ? f
              : best,
          treeFiles[0],
        );
        art = {
          kind: 'workspace',
          name: meta.workspaceId,
          id: meta.workspaceId,
          reviewUrl: entry?.reviewUrl,
          openCount: tree.totalOpen,
          threadCount: 0,
          lastActivity: 0,
          files,
        };
        workspaceArtifacts.set(meta.workspaceId, art);
        artifacts.push(art);
      }
      // A diff member marks the whole workspace as a diff review (members can
      // also include plain 'code' context docs — any diff doc wins).
      if (meta.type === 'diff') art.kind = 'diff';
      art.threadCount += docStore.catalog.threadCounts(meta.docId).total;
      if (lastActivity > art.lastActivity) art.lastActivity = lastActivity;
      continue;
    }

    const decorated = decorate(meta);
    artifacts.push({
      kind: (meta.type as ArtifactKind) ?? 'markdown',
      name: meta.sourceUrl ? basenameOf(meta.sourceUrl) : meta.title || meta.docId,
      id: meta.docId,
      reviewUrl: decorated.reviewUrl,
      openCount,
      threadCount: docStore.catalog.threadCounts(meta.docId).total,
      lastActivity,
    });
  }

  artifacts.sort((a, b) => {
    if (a.openCount !== b.openCount) return b.openCount - a.openCount;
    if (a.lastActivity !== b.lastActivity) return b.lastActivity - a.lastActivity;
    return a.name.localeCompare(b.name);
  });
  return artifacts;
}

function basenameOf(p: string): string {
  let s = p;
  try {
    if (/^https?:\/\//.test(s)) s = new URL(s).pathname;
  } catch {}
  const m = s.match(/[^/\\]+$/);
  return m ? m[0] : s;
}

/** Display label for a project owner (cwd) — its basename, or the raw key. */
function projectLabel(owner: string): string {
  if (owner === 'ungrouped') return 'Ungrouped';
  return basenameOf(owner) || owner;
}

function renderLandingFile(f: LandingFile): string {
  const link = f.reviewUrl
    ? `<a href="${escape(f.reviewUrl)}">${escape(f.name)}</a>`
    : escape(f.name);
  const badge = f.openCount > 0 ? `<span class="badge badge-open">${f.openCount} open</span>` : '';
  return `<li class="ws-file"><span class="ws-file-name">${link}</span>${badge}</li>`;
}

function renderLandingArtifact(a: LandingArtifact): string {
  const kind = ARTIFACT_KIND[a.kind];
  const openBadge =
    a.openCount > 0
      ? `<span class="badge badge-open">${a.openCount} open</span>`
      : a.threadCount > 0
        ? `<span class="badge badge-resolved">all resolved</span>`
        : '';
  const kindBadge = `<span class="badge badge-kind">${kind.glyph} ${escape(kind.label)}</span>`;
  const activityLine =
    a.lastActivity > 0
      ? `<div class="meta">last activity ${escape(formatRelative(a.lastActivity))}</div>`
      : '';

  if (a.files) {
    const fileCount = a.files.length;
    const files = a.files.map(renderLandingFile).join('');
    const nameLink = a.reviewUrl
      ? `<a href="${escape(a.reviewUrl)}">${escape(a.name)}</a>`
      : escape(a.name);
    // Clicking the NAME opens the review's entry file; the caret + file
    // count is the (separate) expansion affordance for the nested list.
    return `<li class="artifact ${a.openCount > 0 ? 'has-open' : ''}">
      <div class="row">
        <span class="art-glyph">${kind.glyph}</span>
        <span class="art-name">${nameLink}</span>
        <span class="badges">${openBadge}<span class="badge badge-kind">${escape(kind.label)}</span></span>
      </div>
      <details class="ws-details">
        <summary><span class="art-sub">${fileCount} file${fileCount === 1 ? '' : 's'}</span></summary>
        <ul class="ws-files">${files || '<li class="ws-file empty">(no files)</li>'}</ul>
      </details>
      ${activityLine}
    </li>`;
  }

  const link = a.reviewUrl
    ? `<a href="${escape(a.reviewUrl)}">${escape(a.name)}</a>`
    : escape(a.name);
  return `<li class="artifact ${a.openCount > 0 ? 'has-open' : ''}">
    <div class="row">
      <span class="art-glyph">${kind.glyph}</span>
      <span class="art-name">${link}</span>
      <span class="badges">${openBadge}${kindBadge}</span>
    </div>
    ${activityLine}
  </li>`;
}

/**
 * Shared chrome for the two server-rendered pages (`/` and `/projects/<owner>`).
 *
 * Mobile is load-bearing here — this is the page Bryan lands on from his
 * phone. Every rule is authored for a 430px viewport first: single column, no
 * fixed widths, and `min-width: 0` on every flex child that holds prose, which
 * is the flex twin of the `minmax(0, 1fr)` grid footgun in
 * docs/product/design-mobile.md. Nothing here reaches into styles.css: the
 * landing page is server-rendered and owns its own styles, so the client
 * bundle's cascade cannot move it.
 */
export const LANDING_CSS = `
*{box-sizing:border-box}
/* Safari on an iPhone enlarges wrapped text in a wide block unless told not to,
   so a two-line row would outsize the one-line row beside it. */
html{-webkit-text-size-adjust:100%}
/* The page's colors by the job each does, so a second theme redefines these
   and no rule. The goal rows, other servers' boards, the bottom bar, the
   inbox and a member's own page read them too. Named --home-* because the
   lead chat docks on this page and reads the app's names (--fg, --border)
   with fallbacks of its own: defining those here would recolor it. The page
   sets no ground, so a dark theme adds one to body. */
:root{
--home-fg:#1b1f23;--home-fg-soft:#57606a;--home-fg-muted:#6e7781;--home-fg-faint:#8b95a1;
--home-link:#2e7dd7;--home-focus:#2e7dd7;--home-fill:#2e7dd7;--home-fill-hover:#2669b8;--home-on-fill:#fff;
--home-line:#f0f2f4;--home-line-item:#f3f4f6;--home-line-files:#eef0f2;--home-row-hover:#f8f9fb;
--home-badge-bg:#f6f8fa;--home-open-bg:#fff1e6;--home-open-fg:#bf5b16;--home-open-line:#e36f1e;
--home-resolved-bg:#e8f5ed;--home-resolved-fg:#2da44e;
--home-review-bg:#fff8f2;--home-review-line:#f5d9c2;
--home-group-hover:rgba(27,31,35,.05);--home-group-press:rgba(27,31,35,.09);
--home-active:#2e7dd7;--home-card-bg:#fff;--home-subtle-bg:#f6f8fa;
--home-control-line:#d0d7de;--home-goal-line:#eadfd4;--home-panel-line:#d8dee4;--home-panel-rule:#eaeef2;
--home-inbox-line:#e6e9ed;--home-notice-line:#e3e6ea;--home-nav-bg:#f8f9fa;--home-nav-line:#ced4da;
--home-scrim:color-mix(in srgb,#000 35%,transparent);--home-modal-shade:color-mix(in srgb,#000 30%,transparent);
--home-inverse-bg:#1b1f23;--home-inverse-fg:#fff;--home-inverse-link:#9cc7f5;
}
body{font:15px/1.55 system-ui,-apple-system,sans-serif;margin:0 auto;max-width:760px;padding:20px 14px 40px;color:var(--home-fg);overflow-wrap:anywhere}
/* The feedback buttons are fixed in the bottom-right ~120px; room below the
   last row so it can scroll out from under them on a phone. */
body:has(claude-feedback-widget){padding-bottom:132px}
h1{font-size:20px;margin:0 0 2px}
/* The title row: the page name, and the owner's link to who has access at
   the far end. Padded to a 36px tap target (design-mobile.md). */
.top{display:flex;align-items:baseline;justify-content:space-between;gap:12px}
.top-link{font-size:13px;display:inline-block;padding:9px 0;flex-shrink:0;margin-left:auto}
.top cw-account{align-self:center}
h2{font-size:12px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;color:var(--home-fg-soft);margin:26px 0 8px;display:flex;flex-wrap:wrap;align-items:baseline;gap:8px}
.count{font-size:11px;font-weight:500;letter-spacing:0;text-transform:none;color:var(--home-fg-faint)}
.summary{color:var(--home-fg-muted);font-size:12px;margin:0 0 4px}
ul{padding:0;list-style:none;margin:0}
a{color:var(--home-link);text-decoration:none}
a:hover{text-decoration:underline}
.grp{border-bottom:1px solid var(--home-line)}
.grp-link{display:block;padding:10px 4px;color:inherit;min-height:44px}
.grp-link:hover{text-decoration:none;background:var(--home-row-hover)}
.grp-row{display:flex;align-items:baseline;gap:8px}
.grp-name{flex:1;min-width:0;font-weight:600;font-size:15px;color:var(--home-link);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.grp-meta{color:var(--home-fg-faint);font-size:12px;margin-top:2px}
.grp-flex{display:flex;align-items:center;gap:8px}
.grp-flex .grp-link{flex:1;min-width:0}
.badge{font-size:10.5px;padding:1.5px 7px;border-radius:99px;background:var(--home-badge-bg);color:var(--home-fg-muted);font-weight:500;flex-shrink:0}
.badge-open{background:var(--home-open-bg);color:var(--home-open-fg)}
.badge-resolved{background:var(--home-resolved-bg);color:var(--home-resolved-fg)}
.badge-kind{background:var(--home-badge-bg);color:var(--home-fg-faint)}
.badges{display:flex;gap:4px;flex-shrink:0;flex-wrap:wrap;justify-content:flex-end}
li.artifact{padding:9px 0;border-bottom:1px solid var(--home-line-item)}
li.artifact.has-open{border-left:3px solid var(--home-open-line);padding-left:10px;margin-left:-13px}
.row{display:flex;align-items:baseline;gap:8px}
.art-glyph{flex-shrink:0;font-size:13px;width:1.4em;text-align:center}
.art-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
/* 36px minimum tap target (design-mobile.md). An inline link is ~23px tall,
   so every link a thumb aims at gets vertical padding rather than a bigger
   font — this page is read on a phone. */
.art-name a{font-weight:600;display:inline-block;padding:7px 0}
.art-sub{color:var(--home-fg-faint);font-size:11px;flex-shrink:0}
.meta{color:var(--home-fg-faint);font-size:11px;margin-top:3px;padding-left:1.4em}
details > summary{display:flex;align-items:baseline;gap:8px;cursor:pointer;list-style:none;min-height:36px;align-items:center}
details > summary::-webkit-details-marker{display:none}
details > summary::before{content:'\\25B8';color:var(--home-fg-faint);font-size:11px;flex-shrink:0}
details[open] > summary::before{content:'\\25BE'}
/* The landing page's folded sections (inactive workspaces, attachments).
   Styled like the h2s so a fold reads as a section heading you can open —
   quiet on purpose: the page is the active list, the folds are the archive. */
.fold{margin-top:26px}
.fold > summary{font-size:12px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;color:var(--home-fg-soft)}
.ws-files{margin:6px 0 0 1.8em;border-left:1px solid var(--home-line-files);padding-left:10px}
.ws-file{display:flex;align-items:baseline;gap:8px;padding:3px 0}
.ws-file-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}
.ws-file-name a{display:inline-block;padding:9px 0}
.ws-file.empty{color:var(--home-fg-faint);font-style:italic}
.empty{color:var(--home-fg-muted);padding:18px 0;font-style:italic;font-size:13px}
.back{font-size:13px;display:inline-block;padding:8px 0;margin-bottom:4px}
footer{margin-top:28px;color:var(--home-fg-faint);font-size:11px}
`;

function landingShell(
  title: string,
  body: string,
  sentry: BrowserSentryConfig | null,
  assets: AssetManifest = {},
  pageCss = '',
  /** Chunks to fetch beside the entry (`entryModulePreloads`). */
  preloads: readonly string[] = [],
): string {
  const preloadLinks = preloads
    .map((c) => `\n<link rel="modulepreload" href="/app/${escape(c)}">`)
    .join('');
  const sentryTags = sentryHeadTags(sentry, 'landing', assets);
  const sentryMeta = sentryTags ? `\n${sentryTags}` : '';
  // The manifest belongs here most of all: `/` is the manifest's own
  // `start_url`, so this is the page a Home Screen install lands on and the
  // most likely page somebody installs FROM.
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escape(title)}</title>
<link rel="manifest" href="/manifest.webmanifest">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<meta name="theme-color" content="#2e7dd7">${sentryMeta}${preloadLinks}
${accountScript(assets)}
<style id="landing-css">${LANDING_CSS}${LANDING_REVIEW_CSS}${LANDING_REMOTE_CSS}${pageCss}</style>
${body}
<footer>POST /workspaces/&lt;ws&gt;/docs · /widget.iife.js · /demos/mockup</footer>`;
}

function renderLandingWorkspaceRow(w: LandingWorkspaceRow): string {
  // Thread/task activity, never `meta.lastActivityAt` — the collector's
  // header says why. The whole row is the tap target, not the name inside
  // it: an inline text link is ~21px tall, under the 36px floor in
  // docs/product/design-mobile.md, and this is the page Bryan opens on a
  // phone.
  const activity =
    w.lastActivity > 0 ? `active ${formatRelative(w.lastActivity)}` : 'no activity yet';
  return `<li class="grp grp-flex">${rowLink(
    w,
    `<div class="grp-row"><span class="grp-name">${escape(w.name)}</span></div>
    <div class="grp-meta">${escape(activity)}${mayBeOld(w)}</div>`,
  )}</li>`;
}

/** The row's tap target, or the same box with no link for a board on another
 *  server whose address is not configured. */
function rowLink(w: LandingWorkspaceRow, inner: string): string {
  return w.href
    ? `<a class="grp-link" href="${escape(w.href)}">
    ${inner}
  </a>`
    : `<div class="grp-link">
    ${inner}
  </div>`;
}

/** Said after the time on a row whose server did not answer the last read. */
const mayBeOld = (w: LandingWorkspaceRow): string =>
  w.remote?.reached === false ? ', may be out of date' : '';

/** A project's last-active time, or why a board elsewhere has none. */
function lastActiveText(w: LandingWorkspaceRow): string {
  if (w.lastActivity > 0) return `${agoText(w.lastActivity, Date.now())}${mayBeOld(w)}`;
  if (!w.remote) return 'no activity yet';
  if (w.remote.reached === null) return 'not read yet';
  return w.remote.reached ? 'last activity not known' : 'not reached';
}

/** The active boards in project order — the order the review flow walks. A
 *  board the ranking has not seen keeps its recency place after the rest. */
function prioritized(rows: LandingWorkspaceRow[], review: LandingReview): LandingWorkspaceRow[] {
  const rank = (w: LandingWorkspaceRow) => review.rankOf.get(w.id) ?? Number.MAX_SAFE_INTEGER;
  return [...rows].sort((a, b) => rank(a) - rank(b));
}

/** One numbered project: its name, then the last hour in a sentence ending in
 *  the grey last-active time — or the time alone for a board gone quiet. */
function renderPrioritizedRow(w: LandingWorkspaceRow, n: number, summary?: string): string {
  return `<li class="grp grp-flex"><span class="rank">${n}</span>${rowLink(
    w,
    `<div class="grp-row"><span class="grp-name">${escape(w.name)}</span></div>
    <div class="grp-summary">${summary ? `${escape(summary)} ` : ''}<span class="ago">${escape(lastActiveText(w))}</span></div>`,
  )}</li>`;
}

function renderLandingProjectLink(p: LandingProjectLink): string {
  return `<li class="grp"><a class="grp-link" href="${escape(p.href)}">
    <div class="grp-row"><span class="grp-name">${escape(p.label)}</span></div>
  </a></li>`;
}

/**
 * Where an item another server holds opens on Home
 * (`workspaces-app/src/reviews/remote-item.ts`). The card is the board's, so
 * while it is up the page wears the board's stylesheets, in the board's
 * order, and none of its own; they are named here because only the server
 * knows the released file names. Outside `#landing-review`, so a redraw of
 * the list never touches it.
 */
function remoteItemHost(assets: AssetManifest): string {
  const css = ['board.css', 'styles.css', 'tokens.css'].map((f) => assetHref(assets, f)).join(' ');
  return `<style>html.remote-item-open body>:not(#remote-item,claude-feedback-widget){display:none!important}</style>
<section id="remote-item" aria-label="Review item" data-css="${css}" hidden></section>`;
}

export function renderLanding(
  model: LandingModel,
  sentry: BrowserSentryConfig | null,
  notesWorkspaceName: string,
  assets: AssetManifest = {},
  review: LandingReview = { items: [], rankOf: new Map(), summaryOf: () => undefined },
  /** Incoming Messages with its styles, below the review items
   *  (inbox/landing.ts). */
  inbox = '',
  /** A board to reach the Workspaces feedback doc at, or '' for no widget.
   *  The board shell's widget, for the same reasons; '' for a visitor. */
  feedbackWorkspaceId = '',
  /** Review items on other servers (landing-remote.ts), inside the review
   *  region so the live swap redraws them with the bar. */
  remote = '',
  /** True when the request proves the owner: the header links to `/access`,
   *  the owner's page of who can reach every board. */
  owner = false,
  /** The board whose lead Home's agent button talks to, or '' for none. */
  leadWorkspaceId = '',
  /** The entry's static chunks, preloaded (`entryModulePreloads`). */
  preloads: readonly string[] = [],
): string {
  const days = Math.round(model.windowMs / 86_400_000);
  // Retired boards are NOT in this denominator. "Nothing active, 3 inactive
  // below" has to mean three rows a reader can go and look at; counting
  // deliberately stood-down boards in it would make the empty state overstate
  // what is still live.
  const total = model.active.length + model.inactive.length;
  // A cut list states what it cut: the empty state names the denominator,
  // and the inactive fold carries its count — "An empty list is a clearance
  // only if you also render the denominator" (docs/process/learnings.md).
  const active =
    model.active.length === 0
      ? total === 0
        ? '<div class="empty">No workspaces yet.</div>'
        : `<div class="empty">Nothing active in the last ${days} days (${total} inactive below).</div>`
      : `<div class="prio-label">Prioritized Projects</div>
<ul>${prioritized(model.active, review)
          // A summary is written from a board's own events, so a board on
          // another server has none; a copy here may hold an old one.
          .map((w, i) =>
            renderPrioritizedRow(w, i + 1, w.remote ? undefined : review.summaryOf(w.id)),
          )
          .join('')}</ul>`;
  const inactive =
    model.inactive.length === 0
      ? ''
      : `<details class="fold"><summary>Inactive workspaces <span class="count">${model.inactive.length}</span></summary>
<ul>${model.inactive.map(renderLandingWorkspaceRow).join('')}</ul></details>`;
  // Folded, not hidden — a retired board is still readable, which is the
  // whole difference between retiring one and deleting it. The count is the
  // denominator the empty state above deliberately leaves out.
  const retired =
    model.retired.length === 0
      ? ''
      : `<details class="fold"><summary>Retired workspaces <span class="count">${model.retired.length}</span></summary>
<ul>${model.retired.map(renderLandingWorkspaceRow).join('')}</ul></details>`;
  // The attachment index stays reachable — one fold of per-project links,
  // not a browser. The "hundreds of bound attachments" live behind
  // /projects/<owner>, fetched only when somebody opens one.
  const projects =
    model.projects.length === 0
      ? ''
      : `<details class="fold"><summary>Attachments by project <span class="count">${model.projects.length}</span></summary>
<ul>${model.projects.map(renderLandingProjectLink).join('')}</ul></details>`;
  // The bottom bar at the mobile tier (`landing-nav.ts`).
  const nav = renderLandingNav(landingSections({ inbox: owner && !!inbox }), leadWorkspaceId);
  // `landing-live.ts` swaps `#landing-review` and `#landing-boards` when a
  // board changes, `#inbox` when its store does, and tells the
  // `pushed` banner when a meeting is joined or left, so it never polls.
  return landingShell(
    'Workspaces',
    `<header class="top"><h1>Workspaces</h1>${
      owner ? '<a class="top-link" href="/access">Who has access</a>' : ''
    }${accountSlot()}</header>
<meeting-banner pushed workspace-name="${escape(notesWorkspaceName)}"></meeting-banner>
<script type="module" src="${assetHref(assets, 'landing.js')}"></script>${
      feedbackWorkspaceId
        ? `
<claude-feedback-widget workspace-id="${escape(feedbackWorkspaceId)}" doc-id="${escape(BOARD_FEEDBACK_DOC_ID)}" view="All workspaces" identity-scope="host"></claude-feedback-widget>`
        : ''
    }
<div id="landing-review">${renderReviewBar(review)}${remote}</div>
${inbox}
<div id="landing-boards">${active}
${inactive}
${retired}
${projects}</div>
${remoteItemHost(assets)}
${nav}`,
    sentry,
    assets,
    LANDING_NAV_CSS,
    preloads,
  );
}

/** The "artifacts on demand" half: one project's contents, fetched only when
 *  somebody asks for that project. Keeping this off `/` is what took the
 *  landing response from ~910 KB to a few KB — the nested per-file lists were
 *  most of the bytes and none of the reason anyone opened the page. */
export function renderProjectPage(
  owner: string,
  artifacts: LandingArtifact[],
  sentry: BrowserSentryConfig | null,
  assets: AssetManifest = {},
): string {
  const body =
    artifacts.length === 0
      ? '<div class="empty">No artifacts in this project.</div>'
      : `<ul>${artifacts.map(renderLandingArtifact).join('')}</ul>`;
  const open = artifacts.reduce((sum, a) => sum + a.openCount, 0);
  return landingShell(
    `${projectLabel(owner)} · Workspaces`,
    `<a class="back" href="/">← all workspaces</a>
<header class="top"><h1>${escape(projectLabel(owner))}</h1>${accountSlot()}</header>
<div class="summary">${escape(owner)}</div>
<div class="summary">${artifacts.length} artifact${artifacts.length === 1 ? '' : 's'} · ${open} open thread${open === 1 ? '' : 's'}</div>
${body}`,
    sentry,
    assets,
  );
}

function formatRelative(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return 'just now';
  if (diff < 3_600_000) return `${Math.round(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.round(diff / 3_600_000)}h ago`;
  if (diff < 7 * 86_400_000) return `${Math.round(diff / 86_400_000)}d ago`;
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// Viewport presets for ?mobile=<preset>. CSS px sizes (logical).
const DEVICE_PRESETS: Record<string, { w: number; h: number; label: string }> = {
  iphone16pm: { w: 440, h: 956, label: 'iPhone 16 Pro Max' },
  iphone16: { w: 393, h: 852, label: 'iPhone 16' },
  iphone15: { w: 393, h: 852, label: 'iPhone 15' },
  iphonese: { w: 375, h: 667, label: 'iPhone SE' },
  pixel8: { w: 412, h: 915, label: 'Pixel 8' },
};

export function renderDeviceFrame(presetName: string, url: URL): string {
  const preset = DEVICE_PRESETS[presetName] ?? DEVICE_PRESETS.iphone16pm!;
  // Build the inner URL with the mobile param stripped to avoid recursion
  const innerParams = new URLSearchParams(url.searchParams);
  innerParams.delete('mobile');
  const innerQs = innerParams.toString();
  const innerUrl = `${url.pathname}${innerQs ? `?${innerQs}` : ''}`;
  const asParam = url.searchParams.get('as') ?? 'bryan';
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8" />
<title>${escape(preset.label)} · ${escape(url.pathname)}</title>
<style>
  html, body { margin: 0; height: 100%; background: #1e2228; font-family: -apple-system, BlinkMacSystemFont, system-ui, sans-serif; color: #eee; }
  body { display: flex; flex-direction: column; align-items: flex-start; gap: 8px; padding: 8px; box-sizing: border-box; overflow: auto; }
  .bar { display: flex; flex-wrap: wrap; gap: 6px; font-size: 11px; color: #cfd3d9; }
  .bar .label { background: rgba(0,0,0,0.5); padding: 3px 9px; border-radius: 99px; }
  .bar a { color: #8fbfff; text-decoration: none; background: rgba(0,0,0,0.5); padding: 3px 9px; border-radius: 99px; }
  .bar a:hover { background: rgba(0,0,0,0.75); }
  .bar a.current { background: #8fbfff; color: #1e2228; }
  .device {
    width: ${preset.w}px;
    height: ${preset.h}px;
    background: #fff;
    border: 1px solid #3a3e45;
    border-radius: 18px;
    box-shadow: 0 14px 40px rgba(0,0,0,0.45);
    overflow: hidden;
    flex: 0 0 auto;
  }
  .device iframe {
    width: 100%;
    height: 100%;
    border: 0;
    display: block;
    background: #fff;
  }
</style>
</head><body>
<div class="bar">
  <span class="label">${escape(preset.label)} · ${preset.w}×${preset.h}</span>
  <a href="?as=${escape(asParam)}">← exit</a>
  <a class="${presetName === 'iphone16pm' ? 'current' : ''}" href="?mobile=iphone16pm&as=${escape(asParam)}">16 Pro Max</a>
  <a class="${presetName === 'iphone16' ? 'current' : ''}" href="?mobile=iphone16&as=${escape(asParam)}">16</a>
  <a class="${presetName === 'iphonese' ? 'current' : ''}" href="?mobile=iphonese&as=${escape(asParam)}">SE</a>
  <a class="${presetName === 'pixel8' ? 'current' : ''}" href="?mobile=pixel8&as=${escape(asParam)}">Pixel 8</a>
</div>
<div class="device"><iframe src="${escape(innerUrl)}" allow="clipboard-write"></iframe></div>
</body></html>`;
}

export function escape(s: string): string {
  return s.replace(/[&<>"']/g, (c) => {
    const map: Record<string, string> = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    };
    return map[c] ?? c;
  });
}
