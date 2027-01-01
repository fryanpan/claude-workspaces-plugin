/**
 * ── Shell and static serving: which page or asset does this address get ──
 *
 * The tail of the router, plus the closure helpers it calls. One subject:
 * given an address and who is asking, hand back an HTML shell, a built
 * asset, a mockup's own file, or a redirect to the address that has one.
 *
 * Everything here is decided AFTER admission, and its only per-request input
 * is the `visitor` the gate resolved, so this went back to the shape A15 and
 * A16 used and A17 could not: a factory of long-lived values, with the
 * visitor passed per call. `request-admission.ts` is the reason that is
 * safe — the visitor reaching this module has already been admitted and
 * scoped, so nothing here re-decides access, and nothing here should.
 *
 * ── Why the helpers and the routes are one file ──
 *
 * They are one decision read at two depths. `isMockupDoc` exists because a
 * mockup sent to the doc shell paints an empty page under a 200, and FOUR
 * route blocks branch on it to avoid exactly that; `addressableWorkspaceFor`
 * exists because a share visitor must be redirected to the workspace they
 * were shared rather than whichever one holds the doc first, and three
 * blocks call it. Split the helpers from the routes and the rules survive
 * only as long as every future block remembers to ask.
 *
 * ── The fall-through contract ──
 *
 * `serveShellRoutes` returns `Response | null` — or a promise of one for
 * `/`, whose review bar loads its docs first. Null means "no block here
 * claimed this address", which is what the run did inside `route()` when a
 * static file was missing: `if (resp) return resp;` and on to the next
 * block. `createServer` answers a null with the same 404 that used to sit at
 * the bottom of the handler, so the ordering inside the run and the ordering
 * around it are both unchanged.
 */
import { existsSync, readFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { attachmentIdOf } from '@claude-workspaces/core';
import type { DocType } from '@claude-workspaces/core';
import type { AppVoiceSeed } from '@claude-workspaces/core/app-voice';
import { assetHref } from '@claude-workspaces/core/asset-manifest';
import {
  BOARD_ID_SLOT,
  SHELL_COPY_PARAM,
  SHELL_COPY_VALUE,
  SHELL_HEADER,
} from '@claude-workspaces/core/kept-shell';
import { withAppVoiceSeed } from '../app-voice/seed.ts';
import type { BrowserSentryConfig, PageType } from '../browser-sentry.ts';
import { injectSentryHead, sentryHeadTags } from '../browser-sentry.ts';
import type { DocStore } from '../doc-store.ts';
import { type FrameHost, ownWindowHeaders } from '../frame-host.ts';
import { timeHomeBuild } from '../home-build-timing.ts';
import type { LandingReview } from '../landing-review.ts';
import { type LandingWorkspaceInput, buildLandingModel } from '../landing.ts';
import type { ShareTarget } from '../middleware/host-guard.ts';
import {
  captureMockup,
  hasMockPage,
  isHtmlMockupSource,
  readMockupBytes,
  readMockupCapture,
  readMockupHtml,
} from '../mockup-capture.ts';
import { injectFrameScripts, readAsset } from '../mockup-frame-scripts.ts';
import {
  MOCK_FRAME_CSP,
  MOCK_HOST_HEADERS,
  fileSandboxHeaders,
  isMockFrameRequest,
  renderMockHost,
  withHeaders,
} from '../mockup-frame.ts';
import { injectLinkedItems, linkedTaskItems } from '../mockup-linked-items.ts';
import { injectMockupLive, parseVersionParam } from '../mockup-live.ts';
import { injectPictures, takePictures } from '../mockup-pictures.ts';
import { listMockupVersions, readMockupVersion, recordMockupVersion } from '../mockup-versions.ts';
import { injectWidget } from '../mockup-widget.ts';
import { decodePathParam } from '../path-params.ts';
import { landingPath } from '../share/share-landing.ts';
import {
  HTML_SHELL_HEADERS,
  appCacheControl,
  askedAddress,
  buildProjectArtifacts,
  collectLandingProjects,
  collectLandingWorkspaces,
  entryModulePreloads,
  readAppAssetManifest,
  renderBoardNotFound,
  renderBoardShell,
  renderDeviceFrame,
  renderLanding,
  renderMockupNotFound,
  renderProjectPage,
  renderReviewNotFound,
  renderSettingsShell,
  renderSigninShell,
  serveStatic,
  serveStaticUnder,
} from '../shells.ts';
import type { TaskStore } from '../tasks.ts';
import { renderWhiteboardShell } from '../whiteboard/page-shell.ts';
import { BOARD_PAGE_PATH, BOARD_PAGE_RESOURCE_PATH } from '../workspace-path.ts';

/** Files the workspaces-app build emits that must ALSO answer at the root
 *  path. See the route for why each one is here rather than under /app/. */
const ROOT_ALIASED_ASSETS = new Set([
  '/sw.js',
  '/sw.js.map',
  '/manifest.webmanifest',
  '/icon.svg',
  '/icon-192.png',
  '/icon-512.png',
  '/apple-touch-icon.png',
]);

/**
 * The settings page's addresses: the section, the prompt list, and one prompt.
 *
 * `/settings` answers the same shell rather than redirecting, because the
 * bundle's own router treats an unknown suffix as the list — one place
 * decides what an address means, and it is not split across a redirect here
 * and a fallback there.
 */
const SETTINGS_PAGE = /^\/settings(?:\/prompts(?:\/[^/]+)?)?\/?$/;

/** What shell and static serving reads. Every member is long-lived; the
 *  request, its address and the admitted visitor arrive per call. */
export interface ShellStaticContext {
  /** The three built asset roots, each null when that bundle was not built.
   *  A null root does not 404 — it declines, and the run falls through. */
  widgetDist: string | null;
  markdownAppDist: string | null;
  demosDir: string | null;
  /** Where a mockup's capture is written and read back. */
  dataDir: string;
  /** Doc store: what an address resolves to, and the meta a mockup is
   *  served from. */
  docStore: DocStore;
  /** The boards, for the board shell's name and the landing page's rows. */
  taskStore: TaskStore;
  /** The browser Sentry config, injected into every shell on the way out.
   *  Null leaves the built bytes exactly as they are. */
  browserSentry: BrowserSentryConfig | null;
  /** The frame-only hostname (`frame-host.ts`), or null when not configured. */
  frameHost: FrameHost | null;
  /** Whether the code sign-in page exists on this deployment. Under
   *  access-only it does not, and `/signin` is a 404 rather than a redirect. */
  emailCodeSignIn: boolean;
  /** The JSON responder, so a refusal here is spelled as a route's. */
  j: (status: number, body: unknown) => Response;
  /** The docId shape check every address-taking block runs first. */
  isValidDocId: (id: string) => boolean;
  /** A 302 that keeps the query string. */
  redirectTo: (path: string, search: string) => Response;
  /** Doc metadata decorated with its review URL, for a project's artifacts. */
  withReviewUrl: <T extends { docId: string; type: DocType; sourceUrl?: string }>(
    meta: T,
  ) => T & { reviewUrl?: string };
  /** The top of `/`: every waiting item's size, the project order, and each
   *  board's last hour in a sentence. See landing-review.ts. Loads the docs
   *  the whole page reads, a slice at a time, before it answers. */
  landingReview: () => Promise<LandingReview>;
  /** The holding-pen board's name, which the landing banner's join names. */
  defaultBoardWorkspaceName: string;
  /** Incoming Messages for the owner, ranked by the page's project order,
   *  or '' (inbox/landing.ts). Asked only when `ownerProven`. */
  landingInbox?: (rankOf: ReadonlyMap<string, number>) => string;
  /** Review items on other servers, text only, or '' (landing-remote.ts).
   *  Handed the review bar's model so a row it already draws is left out. */
  landingRemote?: (review: LandingReview) => string;
  /** The project list with the boards other servers hold added to it
   *  (`withRemoteBoards`, landing-remote.ts). Never asked for a visitor. */
  landingBoards?: (local: LandingWorkspaceInput[]) => LandingWorkspaceInput[];
  /** The app voice socket's path and a fresh token for one doc
   *  (`app-voice/`). Asked only for a frame whose reader may have one. */
  appVoiceSeed: (workspaceId: string, docId: string) => AppVoiceSeed;
}

/** The address this request is asking about, and who is asking. */
export interface ShellStaticRequest {
  req: Request;
  url: URL;
  pathname: string;
  /** The admitted visitor, or null on a local request. Read only to choose
   *  a redirect target, to drop the "all workspaces" arrow, and to leave a
   *  mock's ticket items out of its page — never to widen access, which
   *  `request-admission.ts` has already decided. */
  visitor: ShareTarget | null;
  /** A member's list and signed-in address, when the door they came in by
   *  has one (`request-admission.ts`). Read only to paint the board's way
   *  back to that list and who is signed in. */
  visitorHome: { signedInAs: string } | null;
  /** A person proof on this request names the owner. Read only to decide
   *  whether `/` carries Incoming Messages. */
  ownerProven?: boolean;
  /** This reader holds the owner role on a board — the gate answering an
   *  owner-only item asks (`requireOwner`). Read only for a mock's dock. */
  isBoardOwner?: (workspaceId: string) => boolean;
  /** Whether a mock's frame served to this reader carries an app voice
   *  token (`app-voice/gate.ts`). */
  mayMintAppVoice?: boolean;
}

export interface ShellStatic {
  /** A shell, an asset, a mockup or a redirect — or null when no block here
   *  claimed the address, which the caller answers with its 404. */
  serveShellRoutes: (addressed: ShellStaticRequest) => Response | null | Promise<Response>;
}

export function createShellStatic(ctx: ShellStaticContext): ShellStatic {
  const {
    widgetDist,
    markdownAppDist,
    demosDir,
    dataDir,
    docStore,
    taskStore,
    browserSentry,
    frameHost,
    emailCodeSignIn,
    j,
    isValidDocId,
    redirectTo,
    withReviewUrl,
    landingReview,
    defaultBoardWorkspaceName,
    landingInbox,
    landingRemote,
    landingBoards,
    appVoiceSeed,
  } = ctx;

  /**
   * Which member a review opens on: the meatiest change, matching the entry
   * `create_diff_review` returns. Alphabetical order would land the reviewer
   * on dotfile and config noise on any large review.
   */
  const reviewEntryDocId = (attachmentId: string): string | null => {
    const members = docStore.list().filter((m) => attachmentIdOf(m) === attachmentId);
    if (members.length === 0) return null;
    const best = members.reduce((a, b) =>
      (b.diffAdditions ?? 0) + (b.diffDeletions ?? 0) >
      (a.diffAdditions ?? 0) + (a.diffDeletions ?? 0)
        ? b
        : a,
    );
    return best.docId;
  };

  /** The review app shell for a doc, or its 404. Null when no app is built. */
  const serveDocShell = (docId: string, url: URL): Response | null => {
    if (!markdownAppDist) return null;
    // Docs are file-backed and created upfront via POST /workspaces/:workspaceId/docs. Arriving
    // before an agent has done that gets a clean 404 — there is nothing the
    // app could render for a doc that does not exist.
    if (!docStore.get(docId)) {
      return new Response(renderReviewNotFound(docId), {
        status: 404,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }
    // Device-frame simulation: `?mobile=<preset>` returns a shell hosting the
    // real page in an iframe sized to the preset, so media queries inside it
    // see the small width.
    const mobilePreset = url.searchParams.get('mobile');
    if (mobilePreset) {
      return new Response(renderDeviceFrame(mobilePreset, url), {
        headers: { 'content-type': 'text/html; charset=utf-8', ...ownWindowHeaders(frameHost) },
      });
    }
    // The doc editor's shell is a BUILT file, identical on every box, so the
    // Sentry tags cannot be templated into it at build time — they are box
    // config. Rewritten here on the way out instead, the same way a mockup's
    // own HTML gets the widget. Unconfigured, `injectSentryHead` is skipped
    // and the built bytes go out as they are. The bundle URLs inside are
    // already content-addressed — the BUILD wrote them that way.
    const shell = serveShellHtml(join(markdownAppDist, 'index.html'), 'doc');
    // The same for every doc and every reader, so a device may keep it.
    shell?.headers.set(SHELL_HEADER, 'doc');
    return shell;
  };

  /**
   * A built HTML shell, with the browser Sentry tags added for `pageType`.
   *
   * Read rather than delegated to `serveStatic` because the body can be
   * rewritten on the way out and the response has to describe what was
   * actually SENT. That used to mean re-hashing for an etag; it now means
   * `no-store` and no etag at all, which is the same principle taken one step
   * further — see `HTML_SHELL_HEADERS`.
   */
  const serveShellHtml = (path: string, pageType: PageType): Response | null => {
    if (!existsSync(path)) return null;
    // `no-store`, and no etag to go with it. This shell names the bundle URLs
    // the page will load; a browser holding an old copy of it loads the
    // bundles IT names, and there is no later request in which to notice.
    // Since those URLs are content-addressed, the shell is the only thing
    // that has to stay fresh — and it is about a kilobyte gzipped.
    const raw = readFileSync(path, 'utf8');
    const html = browserSentry
      ? injectSentryHead(raw, browserSentry, pageType, readAppAssetManifest(markdownAppDist))
      : raw;
    return new Response(html, { headers: HTML_SHELL_HEADERS });
  };

  /**
   * Whether a doc is a mockup, and so must never be sent to the doc route.
   *
   * The editor shell renders from server-held content, and a mockup has none —
   * its surface is a host page. Asked for one anyway, the shell loads, finds
   * nothing to show, and paints an empty page under a 200. That is the worst
   * failure shape available: the status says it worked, so nothing upstream
   * reports it and the reviewer is left assuming the mockup itself is broken.
   * Both doc routes therefore check this and redirect instead.
   *
   * Deliberately keyed on the doc's own type rather than `contentKind`: a
   * `workspace` doc also holds no content surface, but its route is the
   * board, not a mockup.
   */
  const isMockupDoc = (docId: string): boolean => docStore.peekMeta(docId)?.type === 'mockup';

  /**
   * A mockup's own HTML, streamed from the file the doc is bound to — with
   * the comment widget added on the way out.
   *
   * The embed is attached HERE rather than written into the file, so a page
   * that a build step generates, or that git tracks, never has to carry review
   * scaffolding to be reviewable. See mockup-widget.ts for the incident that
   * moved it. A page that embeds the widget itself is served untouched.
   *
   * The live file wins whenever it is readable, and serving refreshes the
   * capture from it — so a mock that is still being edited behaves exactly as
   * it always did, and the fallback holds the last thing anyone was shown
   * rather than whatever round one looked like. Only when the file is gone
   * does the capture answer, which is the case that used to be a 404 in front
   * of the reviewer. See mockup-capture.ts.
   */
  const serveMockup = (
    docId: string,
    workspaceId: string,
    req: Request,
    url: URL,
    visitor: ShareTarget | null,
    mayMintAppVoice: boolean,
    isBoardOwner: (workspaceId: string) => boolean,
  ): Response => {
    const notFound = () =>
      new Response(renderMockupNotFound(docId), {
        status: 404,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    const doc = docStore.get(docId);
    if (!doc || !hasMockPage(doc.meta)) return notFound();
    // Absent for a mock sent as HTML: the stored copy is the page, and there
    // is no file to read or watch (`mockup-upload.ts`).
    const source = doc.meta.sourceUrl || undefined;
    // A mockup bound to something that isn't HTML is served as-is, as before:
    // nothing is injected into it and nothing is captured from it.
    // Sandboxed all the same: an SVG opened by its address is a document that
    // runs its own script on this origin (`mockup-frame.ts`).
    if (source !== undefined && !isHtmlMockupSource(source)) {
      // Read as an HTML mock is: refused where the lead writes, checked
      // where a guard covers the path, and never blocking on a FIFO.
      const resp = serveStatic(source, undefined, (p) => readMockupBytes(p));
      return resp ? withHeaders(resp, fileSandboxHeaders(source)) : notFound();
    }
    // An explicit round. `?v=` is a query on the mockup's own address rather
    // than a second address, so nothing about which visitors may read a
    // mockup changes: whoever can open the page can open its history, and
    // whoever cannot, still cannot. Only a whole positive number names a
    // round; any other `v` is the mock's own state, served live.
    const askedVersion = parseVersionParam(url.searchParams.get('v'));
    // Watch the source, so an edit reaches the page this reader is about to
    // have open. Idempotent, and watch-only: nothing here writes to the file.
    if (source !== undefined) docStore.bindings.attachMockupFile(doc.docId, source);
    const live = askedVersion === null && source !== undefined ? readMockupHtml(source) : null;
    if (live !== null) {
      captureMockup(dataDir, doc.docId, live);
      // A serve is also a round, for the case the poll cannot cover: a mock
      // edited while the server was down, or bound by a path that never came
      // through POST. Identical bytes record nothing.
      recordMockupVersion(dataDir, doc.docId, live);
    }
    const versions = listMockupVersions(dataDir, doc.docId);
    const pinned =
      askedVersion === null ? null : readMockupVersion(dataDir, doc.docId, askedVersion);
    // An unknown round is a 404 rather than a silent fall-through to the
    // current page: a reader who followed `?v=2` and got round 5 without being
    // told has been shown the wrong thing under a 200.
    if (askedVersion !== null && pinned === null) return notFound();
    const html = pinned ?? live ?? readMockupCapture(dataDir, doc.docId);
    if (html === null) return notFound();
    // Sentry tags ride out with the widget embed, for the same reason and by
    // the same route: a mockup is somebody's own file, and neither the review
    // scaffolding nor the box's monitoring config belongs in it on disk.
    const shownVersion = askedVersion ?? versions[versions.length - 1]?.v ?? null;
    // The ticket items this mock is about, for the dock. Never for a share
    // visitor: the dock shows a visitor only the mock's own thread asks, and
    // a ticket's items are not something a mock's share was a grant over.
    // Owner-only ones to the board's owner, and answered on the
    // board rather than here (`mockup-linked-items.ts` says why).
    const linked = visitor
      ? []
      : linkedTaskItems({
          docId: doc.meta.docId,
          tasks: taskStore.listTasks(workspaceId),
          reviewsOf: (taskId) => taskStore.listReviewItems(taskId),
          canonical: (id) => docStore.resolveDocId(id),
          owner: isBoardOwner(workspaceId),
          answerAt: (taskId) => landingPath(workspaceId, { kind: 'task', id: taskId }),
        });
    const roundHeaders = {
      // Which copy answered. A page served from the capture is still the
      // page — but "the source file is gone" is a fact somebody may want to
      // act on, and it must not be inferred from the absence of an error.
      'x-mockup-source':
        pinned !== null
          ? 'version'
          : live !== null
            ? 'live'
            : source === undefined
              ? 'stored'
              : 'captured',
      // Which round the bytes are. A reader pinned to an old one, and a
      // test asserting an in-place swap landed, both need this without
      // parsing the page.
      ...(shownVersion !== null ? { 'x-mockup-version': String(shownVersion) } : {}),
    };
    // The address a person opens answers the page that HOLDS the mock, and
    // the mock itself is `?cw-frame=1` inside it, sandboxed — see
    // mockup-frame.ts for why and for how the widget still works. Sentry
    // rides on the host: the frame cannot load the monitoring bundle by URL.
    if (!isMockFrameRequest(url)) {
      const frame =
        frameHost?.frameFor(req, Boolean(visitor), workspaceId, mayMintAppVoice) ?? null;
      const assets = readAppAssetManifest(markdownAppDist);
      const host = renderMockHost({
        workspaceId,
        docId: doc.meta.docId,
        html,
        workspaceName: taskStore.getWorkspace(workspaceId)?.name,
        docTitle: doc.meta.title,
        url,
        // The host relays an answer only for what the frame may answer.
        items: linked
          .filter((i) => i.answerAt === undefined)
          .map((i) => ({ taskId: i.taskId, reviewItemId: i.reviewItemId })),
        visitor: Boolean(visitor),
        coachHref: assetHref(assets, 'coach.js'),
        leadChatHref: assetHref(assets, 'lead-chat.js'),
        styleHrefs: ['styles.css', 'tokens.css'].map((n) => assetHref(assets, n)),
        presenceHref: assetHref(assets, 'presence.js'),
        frame,
        ticketKind: mayMintAppVoice ? 'voice' : 'read',
        widgetDist,
        headTags: sentryHeadTags(browserSentry, 'mockup', assets),
      });
      return new Response(host, {
        headers: {
          ...MOCK_HOST_HEADERS,
          ...ownWindowHeaders(frame),
          // A real page with Sentry injected, so it profiles too — see
          // HTML_SHELL_HEADERS.
          'document-policy': 'js-profiling',
          ...roundHeaders,
        },
      });
    }
    // A frame being opened gets a large mock's pictures after our scripts. A
    // round fetched to be swapped in comes whole, and so does a page with no
    // live script to put them back.
    const late =
      req.headers.get('sec-fetch-dest') === 'iframe' && readAsset(widgetDist, 'mockup-live.js')
        ? takePictures(html)
        : { html, tail: '' };
    const withItems = injectLinkedItems(late.html, linked);
    const withWidget = injectPictures(
      injectMockupLive(injectWidget(withItems, doc.meta.docId, workspaceId), {
        docId: doc.meta.docId,
        workspaceId,
        version: shownVersion,
        versions,
      }),
      late.tail,
    );
    // A mock that loads the app voice client gets its token here, written
    // into the bytes the etag below is hashed from.
    const withVoice = withAppVoiceSeed(withWidget, () =>
      mayMintAppVoice ? appVoiceSeed(workspaceId, doc.meta.docId) : null,
    );
    const body = injectFrameScripts(withVoice, url, widgetDist, markdownAppDist);
    return new Response(body, {
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-cache',
        'content-security-policy': frameHost?.isFrameHost(req)
          ? frameHost.frameCsp
          : MOCK_FRAME_CSP,
        // Content-derived like serveStatic's, and for the same reason: a
        // reload of an unchanged mock should cost a 304, and a deploy that
        // changed nothing should not throw the cache away. Hashed from the
        // BODY WE SEND rather than the file we read — the widget embed and
        // the Sentry head are part of what the browser is holding, so a
        // source-derived tag would revalidate a page whose injected half had
        // changed underneath it. (`serveShellHtml` no longer carries a tag at
        // all — it is `no-store`, so there is nothing stored to validate.)
        etag: `"${Bun.hash(body).toString(16)}"`,
        ...roundHeaders,
      },
    });
  };

  /**
   * The board `/`'s feedback widget reaches the Workspaces feedback doc at,
   * or '' for none. The doc belongs to every board, so any board will do;
   * the default one first. Looked up, never created: reading `/` must not
   * mint a board on an empty server.
   */
  const feedbackWorkspaceId = (): string => {
    const boards = taskStore.listWorkspaces();
    return (boards.find((w) => w.name === defaultBoardWorkspaceName) ?? boards[0])?.id ?? '';
  };

  /** `/` — the landing page. Async only for the review bar's loads.
   *  `feedback` is false for a visitor, as on the board (`renderBoardShell`). */
  const serveLanding = async (
    req: Request,
    ownerProven: boolean,
    feedback: boolean,
  ): Promise<Response> => {
    const partDone = timeHomeBuild(req);
    const review = await landingReview();
    partDone('queue');
    // Bryan's messages, for Bryan's own session only: never for an agent
    // reading `/` from this machine, which proves nobody.
    const inbox = ownerProven && landingInbox ? landingInbox(review.rankOf) : '';
    partDone('messages');
    const local = collectLandingWorkspaces(docStore, taskStore);
    const model = buildLandingModel(
      feedback && landingBoards ? landingBoards(local) : local,
      collectLandingProjects(docStore),
      Date.now(),
    );
    partDone('boards');
    // The landing banner's join files its doc under the default board
    // (the join POST carries no workspaceId from `/`), so the offer
    // names that destination on its face.
    // `no-store` like every other shell, and this one has a second
    // reason of its own: the page IS the model — workspace rows,
    // waiting counts, "active in the last N days". Served with no cache
    // directives at all, as it was, a browser picks its own freshness
    // lifetime and can show a queue that has since been worked.
    const assets = readAppAssetManifest(markdownAppDist);
    const page = new Response(
      renderLanding(
        model,
        browserSentry,
        defaultBoardWorkspaceName,
        assets,
        review,
        inbox,
        feedback ? feedbackWorkspaceId() : '',
        landingRemote ? landingRemote(review) : '',
        ownerProven,
        // Never for a visitor, like the widget: the chat's own route refuses
        // one, and an id it cannot use is a board it was not shared.
        feedback ? (review.planWorkspaceId ?? '') : '',
        entryModulePreloads(markdownAppDist, assets, 'landing.js'),
      ),
      { headers: HTML_SHELL_HEADERS },
    );
    partDone('html');
    return page;
  };

  const serveShellRoutes = ({
    req,
    url,
    pathname,
    visitor,
    visitorHome,
    ownerProven = false,
    isBoardOwner = () => false,
    mayMintAppVoice = false,
  }: ShellStaticRequest): Response | null | Promise<Response> => {
    // --- Static: widget ---
    if (widgetDist && pathname.startsWith('/widget/')) {
      const p = join(widgetDist, pathname.slice('/widget/'.length));
      // serveStaticUnder, like /app/ and /demos/ — this was the one static
      // root built from the request path that skipped the containment
      // check. Inert today (URL normalizes `..` before we see it, and we
      // never decode the remainder), but /widget/ is on the SHARE
      // visitor's allowlist, so it is the last of the three that should
      // be relying on that.
      const resp = serveStaticUnder(widgetDist, p);
      if (resp) return resp;
    }
    if (
      widgetDist &&
      (pathname === '/widget.js' || pathname === '/widget.iife.js' || pathname === '/widget.esm.js')
    ) {
      const map: Record<string, string> = {
        '/widget.js': 'widget.esm.js',
        '/widget.esm.js': 'widget.esm.js',
        '/widget.iife.js': 'widget.iife.js',
      };
      const file = map[pathname]!;
      const p = join(widgetDist, file);
      const resp = serveStatic(p);
      if (resp) return resp;
    }

    // --- Web app files that must live at the ROOT path ---
    //
    // These are the same bytes served under /app/, aliased up a level
    // because the path they are fetched from is load-bearing rather than
    // cosmetic. A service worker's scope cannot exceed the directory it
    // was served from, so a worker at /app/sw.js could never handle a
    // notification click aimed at /workspaces/… . The manifest and icons
    // ride along because a Home Screen install reads them by absolute
    // path and one place for them is simpler than two.
    //
    // Deliberately NOT added to the share-host allowlist in
    // host-guard.ts: enrolling a workspace visitor's phone for push is a
    // scope decision nobody has made, and the allowlist is
    // closed-by-default precisely so it stays a decision.
    if (markdownAppDist && ROOT_ALIASED_ASSETS.has(pathname) && req.method === 'GET') {
      const resp = serveStaticUnder(markdownAppDist, join(markdownAppDist, pathname.slice(1)));
      if (resp) return resp;
    }

    // --- Workspace board (plan §3.9/§3.10: /workspaces/:workspaceId) ---
    // The shell is server-rendered (like the landing page) so the route
    // works — and 404s crisply — whether or not the app bundle has been
    // built; the page's behavior all lives in /app/board.js.
    // Every nav suffix serves the same shell: which destination renders is
    // the client's routing (`navFromPath` in board-presence-model), so all four are
    // deep-linkable — the board banner's "Go to Home", a phone bookmark
    // and a pasted link all land on the destination, not on the board with
    // a hint.
    //
    // The list must stay in step with `BoardNav`, and the cost of it not
    // being is invisible from the client: `setNav` pushes these paths into
    // history, so a suffix missing here costs nothing until somebody
    // RELOADS or shares the URL, at which point they get a 404 on a link
    // the product handed them. That is exactly what `/tasks` and
    // `/activity` did between the nav landing and this line — measured on
    // a staging build, 404 on both while `/home` answered 200.
    //
    // The matcher is BUILT from that list rather than written out here, and
    // it moved out of this file for a second reader: the workspace-scope
    // middleware has to pass these paths over, or a browser asking for a tab
    // would get a JSON body. See `workspace-path.ts`.
    const boardPageMatch = pathname.match(BOARD_PAGE_PATH);
    if (boardPageMatch && req.method === 'GET') {
      const workspaceId = decodeURIComponent(boardPageMatch[1] ?? '');
      const workspace = taskStore.getWorkspace(workspaceId);
      if (!workspace) {
        return new Response(renderBoardNotFound(workspaceId, askedAddress(url)), {
          status: 404,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      const assets = readAppAssetManifest(markdownAppDist);
      // The copy a device keeps for every board: this page with a slot where
      // the id goes and no name. A visitor's page is theirs, so not for them.
      const copy = !visitor && url.searchParams.get(SHELL_COPY_PARAM) === SHELL_COPY_VALUE;
      const named = copy ? { id: BOARD_ID_SLOT, name: '' } : workspace;
      return new Response(
        renderBoardShell(named.id, named.name, {
          feedback: !visitor,
          // A visitor's shell leaves out the owner's chrome. Where their
          // door lists their boards at `/`, it keeps the arrow back to that
          // list and says who is signed in.
          visitor: Boolean(visitor),
          visitorHome,
          sentry: browserSentry,
          assets,
          preloadChunks: entryModulePreloads(markdownAppDist, assets, 'board.js'),
        }),
        { headers: { ...HTML_SHELL_HEADERS, ...(copy ? { [SHELL_HEADER]: 'board' } : {}) } },
      );
    }

    /**
     * --- Resources under the workspace they belong to ---
     *
     * `/workspaces/<workspaceId>/docs/<docId>`,
     * `/workspaces/<workspaceId>/mockups/<docId>`,
     * `/workspaces/<workspaceId>/attachments/<setId>`.
     *
     * The workspace segment is CONTEXT, not authorization. It tells the
     * page (and the reader) which workspace they are in, and it is what
     * the back arrow and the sidebar build their links from. It is
     * deliberately not checked against the doc's own filing: a doc moved
     * between workspaces would otherwise 404 every link already handed
     * out, and the check that does matter — is this visitor allowed to
     * see this resource — belongs to the share guard, which checks the
     * workspace AND the resource and is the only thing that should.
     */
    const wsResourceMatch = pathname.match(BOARD_PAGE_RESOURCE_PATH);
    if (wsResourceMatch && req.method === 'GET') {
      const wsSeg = decodeURIComponent(wsResourceMatch[1] ?? '');
      const kind = wsResourceMatch[2] ?? '';
      // No `.html` twin. `/mockup/<docId>.html` was accepted beside
      // `/mockup/<docId>` because agents pasted whichever read like a page,
      // and it is a second spelling of one resource — the thing this cutover
      // exists to remove. The suffixed form now names a doc that does not
      // exist, and answers the ordinary not-found page.
      const id = decodeURIComponent(wsResourceMatch[3] ?? '');
      if (kind === 'attachments') {
        // A review is a set of docs, not a page. Send the reader to the
        // member worth opening first — the same entry `create_diff_review`
        // picks, so the URL and the tool agree on where a review starts.
        const entry = reviewEntryDocId(id);
        if (!entry) {
          return new Response(renderReviewNotFound(id), {
            status: 404,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        return redirectTo(
          `/workspaces/${encodeURIComponent(wsSeg)}/docs/${encodeURIComponent(entry)}`,
          url.search,
        );
      }
      if (!isValidDocId(id)) return j(400, { error: 'bad docId' });
      const canonical = docStore.get(id)?.docId ?? id;
      if (kind === 'mockups') {
        return serveMockup(canonical, wsSeg, req, url, visitor, mayMintAppVoice, isBoardOwner);
      }
      const whiteboard = docStore.peekMeta(canonical);
      if (kind === 'whiteboards' || whiteboard?.type === 'whiteboard') {
        if (whiteboard?.type !== 'whiteboard' || !docStore.get(canonical)) {
          return new Response(renderReviewNotFound(canonical), {
            status: 404,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        if (kind !== 'whiteboards') {
          return redirectTo(
            `/workspaces/${encodeURIComponent(wsSeg)}/whiteboards/${encodeURIComponent(canonical)}`,
            url.search,
          );
        }
        const page = renderWhiteboardShell(
          {
            workspaceId: wsSeg,
            docId: canonical,
            title: whiteboard.title ?? 'Whiteboard',
            visitor: visitor !== null,
          },
          browserSentry,
          readAppAssetManifest(markdownAppDist),
        );
        return new Response(page, { headers: HTML_SHELL_HEADERS });
      }
      if (isMockupDoc(canonical)) {
        return redirectTo(
          `/workspaces/${encodeURIComponent(wsSeg)}/mockups/${encodeURIComponent(canonical)}`,
          url.search,
        );
      }
      const served = serveDocShell(canonical, url);
      if (served) return served;
    }

    // --- Markdown app (surface 1) ---
    //
    // `/review/<docId>` — where every doc used to live — IS GONE, and so is
    // `/mockup/<docId>` below. Not redirected, not 410'd: deleted. That is
    // the cutover's rule, and a redirect is the version of it that never
    // finishes — every bookmark, comment thread and skill that still says
    // `/review/<id>` keeps working, so nothing is ever rewritten and the
    // second address stays in the product for as long as the redirect does.
    // The cutover ships as one version bump with a session restart behind
    // it, and a stale caller getting a 404 is the intended direction of the
    // failure. A doc's page is `/workspaces/<ws>/docs/<id>`; a mockup's is
    // `/workspaces/<ws>/mockups/<id>`, and both are served by the board-page
    // branch above.
    if (markdownAppDist && pathname.startsWith('/app/')) {
      const rel = pathname.slice('/app/'.length);
      const p = join(markdownAppDist, rel);
      const resp = serveStaticUnder(markdownAppDist, p, appCacheControl(basename(rel)));
      if (resp) return resp;
    }

    // --- Demos ---
    if (demosDir && pathname.startsWith('/demos/')) {
      let p = join(demosDir, pathname.slice('/demos/'.length));
      if (!extname(p)) p = join(p, 'index.html');
      const resp = serveStaticUnder(demosDir, p);
      if (resp) return resp;
    }

    // --- Settings ---
    //
    // OUTSIDE the board on purpose: five of the seven prompts this page lists
    // belong to the server rather than to any one board, and the reader
    // tuning them is tuning the machine. `?ws=` says which board he came
    // from, which is context for the rail's links, and the bundle reads it.
    //
    // Both addresses serve the SAME shell — the list and one open prompt are
    // the client's own routing — so a pasted `/settings/prompts/meeting-notes`
    // lands on that prompt rather than on a 404. Same rule, and the same
    // measured failure, as the board's nav suffixes above.
    //
    // Refused for a visitor: this is the machine's configuration, and a share
    // is a grant over one board. A visitor never reaches here anyway (the
    // share host's allowlist is closed by default); the check is the second
    // lock rather than the first.
    if (SETTINGS_PAGE.test(pathname) && req.method === 'GET') {
      if (visitor) return j(403, { error: 'not available to share visitors' });
      return new Response(
        renderSettingsShell(browserSentry, readAppAssetManifest(markdownAppDist)),
        { headers: HTML_SHELL_HEADERS },
      );
    }

    // --- Sign-in page ---
    // Server-rendered shell like the board's, so the route works — and the
    // page's behavior all lives in /app/signin.js. Identity, not access:
    // the tailnet reaches everything signed out; this page only lets a
    // person claim who they are (`/api/auth/*` above).
    if (pathname === '/signin' && req.method === 'GET') {
      // Turned off under access-only: the page's whole job is to prove an
      // address, and Access proved one before the request arrived. 404
      // rather than a redirect, so nothing links here and nothing lands
      // here — a dead end is exactly what this removes.
      if (!emailCodeSignIn) return j(404, { error: 'not_found' });
      return new Response(renderSigninShell(browserSentry, readAppAssetManifest(markdownAppDist)), {
        headers: HTML_SHELL_HEADERS,
      });
    }

    // --- Landing ---
    if (pathname === '/') return serveLanding(req, ownerProven, !visitor);

    // --- One project's artifacts, on demand ---
    // The landing page deliberately does not carry these. Work here is
    // proportional to the project somebody actually opened, not to every
    // doc on the server.
    if (pathname.startsWith('/projects/')) {
      // The one shared decoder, not a try/catch of its own. The front-door
      // guard already answered a bad escape with 400 `bad-path` before this
      // route was reached, so the `undefined` branch is unreachable from the
      // network — but a second, differently-worded 400 was a second answer to
      // the same question, and the next reader could not tell which one the
      // server actually gives. See `path-params.ts`.
      const owner = decodePathParam(pathname.slice('/projects/'.length));
      if (owner === undefined) return new Response('bad project', { status: 400 });
      if (owner === '') return new Response('not found', { status: 404 });
      const artifacts = buildProjectArtifacts(docStore, withReviewUrl, owner);
      return new Response(
        renderProjectPage(owner, artifacts, browserSentry, readAppAssetManifest(markdownAppDist)),
        { status: artifacts.length === 0 ? 404 : 200, headers: HTML_SHELL_HEADERS },
      );
    }
    return null;
  };

  return { serveShellRoutes };
}
