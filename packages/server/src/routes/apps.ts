/**
 * ── A dev server as a board resource: attached by an agent, read by members ──
 *
 * Two addresses, one family:
 *
 *   POST /workspaces/<ws>/apps            attach a loopback dev server
 *   GET  /workspaces/<ws>/apps/<id>/<p>   the app's page or file at <p>
 *   POST|PUT|PATCH|DELETE …/apps/<id>/<p> a write the app itself answers
 *   POST /workspaces/<ws>/apps/<id>       ask the agent again to start it
 *
 * The last is the waiting page's "Ask again" (`app-waiting-page.ts`). It is
 * the bare address, with no slash after the id, because every address below
 * the slash is the app's own path and a verb there would shadow one.
 *
 * The attach is an agent's act, like every other bind: a browser is refused
 * whatever its origin, and the origin must be loopback (`app-proxy.ts` has
 * the rule and why). It makes a doc of type `app` whose `sourceUrl` is the
 * origin, filed on the board, so the record persists the way a mock's does
 * and a restart keeps it.
 *
 * The read proxies `<origin>/<p>`, or `<origin><prefix><p>` for an app
 * attached with `servesPrefix` (a Vite dev server started with `base` set to
 * the prefix, which answers nothing outside it). A document gets the mock's shape
 * (`mockup-frame.ts`): the address a person opens answers a host page
 * holding one sandboxed frame, and the frame (`?cw-frame=1`) is the app's
 * own HTML with the widget and the bridge written in, so the widget comments
 * on the app doc and the app runs with an opaque origin that cannot act as
 * the reader. Everything else passes through as bytes, streamed, so the dev
 * server's reload event stream reaches the page as it is written. Nothing
 * inside the page is rewritten: the site builds its links under the prefix.
 * A websocket under the same prefix is `routes/app-socket.ts`.
 *
 * Reads are decided above this module. The host guard admits a share or
 * collab visitor to `apps/<id>/…` only for an app filed on the board in the
 * path; the workspace-scope middleware has already refused an app that is
 * not on this board. The ask-again POST sends a fixed notice and
 * `AppOutages.askAgain` holds it to one per two minutes.
 *
 * Writes under the slash are decided here, because the host guard cannot
 * tell a share-link visitor from a member: `appWriteRefusal` (`app-proxy.ts`)
 * admits only the owner and signed-in members, from the board's own origin.
 * The app's script sends them through the host page's relay
 * (`widget/src/mock-relay-policy.ts`), so they carry that origin.
 */
import type { DocMeta, DocType } from '@claude-workspaces/core';
import type { AppStateSeed } from '@claude-workspaces/core/app-state';
import type { AppVoiceSeed } from '@claude-workspaces/core/app-voice';
import { assetHref } from '@claude-workspaces/core/asset-manifest';
import { appFrameResponse, nestedAsk, nestedLocation, nestedRefusal } from '../app-frame.ts';
import type { AppOutages } from '../app-outage.ts';
import {
  APP_ADDRESS,
  APP_WRITE_METHODS,
  appPrefix,
  appWriteRefusal,
  appWriterOf,
  isHtmlResponse,
  parseLoopbackOrigin,
  relayedResponseHeaders,
  upstreamBase,
  upstreamRequestHeaders,
  upstreamUrl,
} from '../app-proxy.ts';
import type { AppStateReader } from '../app-state/gate.ts';
import { fetchFromApp, readAppBody } from '../app-upstream-timing.ts';
import { APP_DOWN_HEADER, renderAppWaiting } from '../app-waiting-page.ts';
import { type BrowserSentryConfig, sentryHeadTags } from '../browser-sentry.ts';
import type { DocStore } from '../doc-store.ts';
import { type FrameHost, ownWindowHeaders, repeatedDoorRedirect } from '../frame-host.ts';
import { type WorkspaceScope, restIs } from '../middleware/workspace-scope.ts';
import { browserCannotBindBody, isBrowserRequest } from '../middleware/write-gate.ts';
import { MOCK_HOST_HEADERS, isMockFrameRequest, renderMockHost } from '../mockup-frame.ts';
import { appLinkWarning, linksOutsidePrefix, rootRelativePageLinks } from '../mockup-page-links.ts';
import { nestedReader } from '../nested-frame-token.ts';
import { loopbackFetch } from '../outbound-fetch.ts';
import { readAppAssetManifest, renderAppNotFound } from '../shells.ts';
import { safeDecodeSegment } from '../workspace-path.ts';
import type { AppAttachBody } from './doc-lifecycle-contract.ts';
import { sent } from './route-contract.ts';

/** What the app routes read. Every member is long-lived. */
export interface AppRoutesContext {
  docStore: DocStore;
  j: (status: number, body: unknown) => Response;
  safeJson: (req: Request) => Promise<Record<string, unknown> | null>;
  isValidDocId: (id: string) => boolean;
  fileUnderBoardWorkspace: (attachmentId: string, requested?: string) => string | undefined;
  withReviewUrl: <T extends { docId: string; type: DocType; sourceUrl?: string }>(
    meta: T,
  ) => T & { reviewUrl?: string };
  widgetDist: string | null;
  markdownAppDist: string | null;
  browserSentry: BrowserSentryConfig | null;
  /** This server's own port, which an app may not be bound to. */
  ownPort: () => number | undefined;
  /** Who is told when an app's dev server stops answering (`app-outage.ts`). */
  appOutages: AppOutages;
  /** An agent's display name off the identity roster, when it has one. */
  agentName: (agentId: string) => string | undefined;
  /** The frame-only hostname (`frame-host.ts`), or null when not configured. */
  frameHost: FrameHost | null;
  /** The server's cookie key, which the nested token's key is derived from. */
  cookieKey: () => string;
  /** The app voice socket's path and a fresh token for one doc (`app-voice/`). */
  appVoiceSeed: (workspaceId: string, docId: string) => AppVoiceSeed;
  /** The app state seed for one reader of one doc, and the reader the frame
   *  ticket names when they may edit it (`app-state/gate.ts`). */
  appStateSeed: (workspaceId: string, docId: string, reader: AppStateReader) => AppStateSeed;
  appStateFrameGrant: (reader: AppStateReader) => { id: string; name: string } | undefined;
}

export interface AppRouteRequest {
  req: Request;
  url: URL;
  scope: WorkspaceScope | undefined;
  /** A share visitor, admitted above; read only to draw the host page's
   *  link back to the board, never to decide access. */
  visitor: boolean;
  /** The Access address of a visitor admitted as a board member, or null.
   *  Their host page frames the app on the frame hostname with a ticket
   *  naming them (`frame-host.ts`), so the app's own scripts load behind
   *  Access. */
  member: string | null;
  /** Whether the frame served to this reader carries an app voice token
   *  (`app-voice/gate.ts`). */
  mayMintAppVoice: boolean;
  /** Who reads the app on a board, for its state token (`app-state/gate.ts`). */
  appStateReader: (workspaceId: string) => AppStateReader;
  /** The origin this request was served on, for the write rule's `Origin`
   *  check (`policyFor(req).requestOrigin`). */
  requestOrigin: () => string;
}

/** The board's name off the record the scope resolved, for the tab title. */
function boardName(scope: WorkspaceScope | undefined): string | undefined {
  const name = (scope?.board as { name?: unknown } | undefined)?.name;
  return typeof name === 'string' ? name : undefined;
}

/** How long an attach waits to learn whether the dev server answers. */
const PROBE_MS = 1500;

/**
 * The status "The app is not running" is served with. NOT 502: Cloudflare
 * replaces an origin's 502 or 504 with its own branded "Bad gateway" page
 * (developers.cloudflare.com/support/troubleshooting/http-status-codes/
 * cloudflare-5xx-errors/error-502-504/), and that is what the owner read
 * through the tunnel on 24 September while this server was up and answering.
 * An origin 503 reaches the visitor with the origin's own HTML — Cloudflare's
 * 503 page tells the two apart by whether the page names cloudflare (same
 * docs, error-503/) — and 503 is also the true statement: this server is
 * fine, the service behind it is temporarily unavailable.
 */
const APP_DOWN_STATUS = 503;

/** An attach's `producedBy`, kept only when it is a plain agent id. */
function producedByOf(v: unknown): { agentId: string } | undefined {
  const id = (v as { agentId?: unknown } | null | undefined)?.agentId;
  return typeof id === 'string' && /^[\w.:-]{1,128}$/.test(id) ? { agentId: id } : undefined;
}

const html = (body: string, status: number): Response =>
  new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8' } });

/** The app routes, or `undefined` when neither matched. */
export async function handleAppRoutes(
  ctx: AppRoutesContext,
  rq: AppRouteRequest,
): Promise<Response | undefined> {
  const { scope, req } = rq;
  if (restIs(scope, 'apps') && req.method === 'POST') return attachApp(ctx, rq, scope.workspaceId);
  const m = scope?.rest.match(APP_ADDRESS);
  if (!scope || !m) return undefined;
  if (req.method === 'POST' && m[2] === undefined) return askAgain(ctx, m[1] ?? '');
  if (APP_WRITE_METHODS.has(req.method)) {
    const refused = appWriteRefusal({
      writer: appWriterOf(rq.visitor, rq.member),
      origin: req.headers.get('origin'),
      boardOrigin: rq.requestOrigin(),
    });
    if (refused) return ctx.j(403, refused);
  } else if (req.method !== 'GET' && req.method !== 'HEAD') {
    return ctx.j(405, {
      error: 'method_not_allowed',
      allowed: ['GET', 'HEAD', ...APP_WRITE_METHODS],
    });
  }
  return serveApp(ctx, rq, scope.workspaceId, m[1] ?? '', m[2]);
}

async function attachApp(
  ctx: AppRoutesContext,
  rq: AppRouteRequest,
  workspaceId: string,
): Promise<Response> {
  const { docStore, j } = ctx;
  // A bind names something on this machine. Agents only, as every bind is.
  if (isBrowserRequest(rq.req.headers)) return j(403, browserCannotBindBody());
  const body = sent<AppAttachBody>(await ctx.safeJson(rq.req));
  const name = typeof body?.docId === 'string' ? body.docId : '';
  if (!ctx.isValidDocId(name)) return j(400, { error: 'bad docId' });
  const origin = parseLoopbackOrigin(body?.origin, ctx.ownPort());
  if (!origin.ok) return j(400, { error: 'origin_not_loopback', message: origin.error });
  // Whether the dev server serves under the board's prefix (Vite's `base`). Omitted keeps
  // what the app has, so a re-attach for its link cannot turn the mode off by forgetting it.
  const servesPrefix = body?.servesPrefix;
  if (servesPrefix !== undefined && typeof servesPrefix !== 'boolean') {
    return j(400, { error: 'bad servesPrefix', message: 'servesPrefix must be true or false.' });
  }
  // A name already held by a doc stays that doc, as a create through the
  // docs route does (`doc-create-conflict.ts`). Turning a markdown doc into
  // an app would strand its content behind a proxy, and pointing an app at
  // another port would put the doc's comments on a page somebody else
  // serves. Attaching the same origin again is a no-op and passes.
  const held = docStore.peekMeta(name);
  const conflict = !held
    ? null
    : held.type !== 'app'
      ? 'type'
      : held.sourceUrl !== origin.origin
        ? 'source'
        : null;
  if (held && conflict) {
    return j(409, {
      error: 'doc_exists',
      docId: held.docId,
      conflict,
      message:
        conflict === 'type'
          ? `"${name}" is already a ${held.type ?? 'doc'}. Pick another name for the app.`
          : `"${name}" is already attached to ${held.sourceUrl ?? 'another origin'}. Pick another name for this origin.`,
    });
  }
  const producedBy = producedByOf(body?.producedBy);
  const created = docStore.createForCaller(name, {
    type: 'app',
    ...(typeof body?.title === 'string' ? { title: body.title } : {}),
    ...(typeof body?.owner === 'string' ? { owner: body.owner } : {}),
    // Who to tell when the dev server stops answering (`app-outage.ts`).
    ...(producedBy ? { producedBy } : {}),
  });
  if (!created.ok) return j(400, { error: created.error });
  const docId = created.doc.docId;
  // The origin is set as a repoint rather than at creation: a creation that
  // carries a `sourceUrl` asks the repo registry which document that PATH
  // is, and an origin is not a path.
  docStore.getOrCreate(docId, {
    sourceUrl: origin.origin,
    ...(servesPrefix !== undefined ? { appServesPrefix: servesPrefix } : {}),
  });
  ctx.fileUnderBoardWorkspace(docId, workspaceId);
  const stored = docStore.get(docId)?.meta ?? created.doc.meta;
  const prefix = appPrefix(workspaceId, docId);
  const root = await probe(`${origin.origin}${upstreamBase(stored, workspaceId, docId)}`);
  const meta = ctx.withReviewUrl(stored);
  // A dev server started without the board's base path writes links that
  // leave the mount. An unreachable app is not judged: there is no page yet.
  const escaping =
    root.html === null ? [] : linksOutsidePrefix(rootRelativePageLinks(root.html), prefix);
  const warning = appLinkWarning(escaping, prefix);
  return j(200, {
    ...(warning ? { warning: warning.message, linkWarning: warning } : {}),
    docId,
    prefix,
    origin: origin.origin,
    servesPrefix: stored.appServesPrefix === true,
    reachable: root.reachable,
    reviewUrl: meta.reviewUrl,
    url: meta.reviewUrl,
    meta,
  });
}

/**
 * "Ask again" from the waiting page: a fresh notice for the outage in
 * progress. No body is read — the app, the agent and the words all come from
 * the records — so the only input is the doc id in the path.
 */
function askAgain(ctx: AppRoutesContext, rawId: string): Response {
  const { docStore, j } = ctx;
  const id = safeDecodeSegment(rawId);
  if (!ctx.isValidDocId(id)) return j(400, { error: 'bad docId' });
  const meta = docStore.peekMeta(docStore.resolveDocId(id));
  if (meta?.type !== 'app') return j(404, { error: 'app_not_found' });
  const asked = ctx.appOutages.askAgain(meta.docId);
  if (asked.ok) {
    return j(200, {
      askedAt: asked.askedAt,
      to: ctx.agentName(asked.to) ?? asked.to,
      addressedAs: asked.addressedAs,
    });
  }
  if (asked.reason === 'too_soon') {
    const r = j(429, { error: 'asked_recently', retryAt: asked.retryAt });
    r.headers.set(
      'retry-after',
      String(Math.max(1, Math.ceil((asked.retryAt - Date.now()) / 1000))),
    );
    return r;
  }
  return j(409, { error: asked.reason === 'nobody' ? 'nobody_to_ask' : 'app_answering' });
}

/** The page a reader gets while the app is down, uncached and marked. */
function waitingResponse(
  ctx: AppRoutesContext,
  workspaceId: string,
  meta: DocMeta,
  prefix: string,
): Response {
  const now = Date.now();
  // `failed` has just recorded the outage; the fallback is for the page, never
  // for a state that should exist.
  const outage = ctx.appOutages.outage(meta.docId) ?? { since: now, askedAt: now };
  const body = renderAppWaiting({
    app: meta.title || meta.docId,
    boardHref: `/workspaces/${encodeURIComponent(workspaceId)}`,
    askUrl: prefix.replace(/\/$/, ''),
    outage,
    ...(outage.to ? { askedName: ctx.agentName(outage.to) ?? outage.to } : {}),
    now,
  });
  return new Response(body, {
    status: APP_DOWN_STATUS,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      // The edge must not keep the error page once the app is back.
      'cache-control': 'no-store',
      [APP_DOWN_HEADER]: '1',
    },
  });
}

/** The app's origin was checked as loopback when it was attached. */
const attachedAppFetch = loopbackFetch('attached-app');

/** The most of the root page the link check reads. */
const PROBE_HTML_MAX = 2 * 1024 * 1024;

/** Does anything answer at the app's root, and what HTML is its page?
 *  `root` is the origin and the path the app's first page is asked at.
 *  Informational: a server not started yet is an ordinary state to attach
 *  in. `html` is null for anything but a 2xx HTML answer. */
async function probe(root: string): Promise<{ reachable: boolean; html: string | null }> {
  let r: Response;
  try {
    r = await attachedAppFetch(root, {
      redirect: 'manual',
      signal: AbortSignal.timeout(PROBE_MS),
    });
  } catch {
    return { reachable: false, html: null };
  }
  const length = Number(r.headers.get('content-length') ?? 0);
  if (!r.ok || !isHtmlResponse(r.headers) || length > PROBE_HTML_MAX) {
    await r.body?.cancel();
    return { reachable: true, html: null };
  }
  try {
    const html = await r.text();
    return { reachable: true, html: html.length > PROBE_HTML_MAX ? null : html };
  } catch {
    return { reachable: true, html: null };
  }
}

async function serveApp(
  ctx: AppRoutesContext,
  rq: AppRouteRequest,
  workspaceId: string,
  rawId: string,
  tail: string | undefined,
): Promise<Response> {
  const { docStore, j } = ctx;
  const { req, url } = rq;
  const id = safeDecodeSegment(rawId);
  if (!ctx.isValidDocId(id)) return j(400, { error: 'bad docId' });
  const canonical = docStore.resolveDocId(id);
  const meta: DocMeta | undefined = docStore.peekMeta(canonical);
  const origin = meta?.type === 'app' ? meta.sourceUrl : undefined;
  if (!meta || !origin) return html(renderAppNotFound(id), 404);
  const prefix = appPrefix(workspaceId, meta.docId);
  // `apps/<id>` with no slash: the app's relative links would resolve one
  // level up, outside it.
  if (tail === undefined) {
    return new Response(null, { status: 302, headers: { location: `${prefix}${url.search}` } });
  }
  const repeated = repeatedDoorRedirect(req.method, tail, prefix, url.search);
  if (repeated) return repeated;
  const target = upstreamUrl(origin, tail, url.search, upstreamBase(meta, workspaceId, meta.docId));
  if (!target) return j(400, { error: 'path_outside_app' });
  // A page of this app framed inside another of its pages (`app-frame.ts`).
  const reader = nestedReader(rq.visitor, rq.member);
  const own = { workspaceId, docId: meta.docId, reader };
  const nested = nestedAsk(url, ctx.cookieKey(), own);
  if (nested === 'refused') return nestedRefusal();

  const writes = APP_WRITE_METHODS.has(req.method);
  let up: Response;
  try {
    up = await fetchFromApp(req, target, {
      method: req.method,
      headers: upstreamRequestHeaders(req.headers),
      ...(writes ? { body: await req.arrayBuffer() } : {}),
      redirect: 'manual',
      // A reader who closes the page closes the upstream request too, which
      // is what ends a proxied event stream rather than leaving it open.
      signal: req.signal,
    });
  } catch (err) {
    // A reader who closed the page aborts the fetch; that is not an outage.
    if (req.signal.aborted) return new Response(null, { status: APP_DOWN_STATUS });
    ctx.appOutages.failed({
      workspaceId,
      docId: meta.docId,
      ...(meta.title ? { title: meta.title } : {}),
      origin,
      prefix,
      reason: err instanceof Error ? err.message : String(err),
      ...(meta.producedBy?.agentId ? { attachedBy: meta.producedBy.agentId } : {}),
    });
    // A save answered with a page would read as success to a script.
    if (writes) return j(APP_DOWN_STATUS, { error: 'app_not_running' });
    return waitingResponse(ctx, workspaceId, meta, prefix);
  }
  ctx.appOutages.answered(meta.docId);
  const headers = relayedResponseHeaders(up.headers, origin, prefix);
  const moved = nested === 'yes' ? headers.get('location') : null;
  if (moved !== null) headers.set('location', nestedLocation(moved, url, prefix));

  // A redirect goes out as one, whatever body the app gave it.
  const redirect = up.status >= 300 && up.status < 400 && headers.has('location');
  if (req.method === 'GET' && !redirect && isHtmlResponse(up.headers)) {
    const page = await readAppBody(req, () => up.text());
    const dest = req.headers.get('sec-fetch-dest');
    const onFrameHost = ctx.frameHost?.isFrameHost(req) === true;
    if (isMockFrameRequest(url)) {
      const frame = {
        page,
        url,
        status: up.status,
        scope: own,
        cookieKey: ctx.cookieKey(),
        frameHost: onFrameHost ? ctx.frameHost : null,
        widgetDist: ctx.widgetDist,
        markdownAppDist: ctx.markdownAppDist,
        voiceSeed: () => (rq.mayMintAppVoice ? ctx.appVoiceSeed(workspaceId, meta.docId) : null),
        stateSeed: () => ctx.appStateSeed(workspaceId, meta.docId, rq.appStateReader(workspaceId)),
      };
      return appFrameResponse(frame, nested === 'yes');
    }
    // A person gets the host page, an in-app fetch of HTML the bytes; never on
    // the frame hostname, which only holds frames (`frame-host.ts`).
    if ((dest === null || dest === 'document') && !onFrameHost) {
      const assets = readAppAssetManifest(ctx.markdownAppDist);
      const frame =
        ctx.frameHost?.frameFor(
          req,
          rq.visitor,
          workspaceId,
          rq.mayMintAppVoice,
          rq.member ?? undefined,
          ctx.appStateFrameGrant(rq.appStateReader(workspaceId)),
        ) ?? null;
      const host = renderMockHost({
        workspaceId,
        docId: meta.docId,
        html: page,
        workspaceName: boardName(rq.scope),
        docTitle: meta.title,
        url,
        items: [],
        visitor: rq.visitor,
        coachHref: assetHref(assets, 'coach.js'),
        leadChatHref: assetHref(assets, 'lead-chat.js'),
        styleHrefs: [assetHref(assets, 'styles.css'), assetHref(assets, 'tokens.css')],
        presenceHref: assetHref(assets, 'presence.js'),
        accountHref: assetHref(assets, 'account.js'),
        frame,
        widgetDist: ctx.widgetDist,
        headTags: sentryHeadTags(ctx.browserSentry, 'mockup', assets),
      });
      return new Response(host, {
        status: up.status,
        headers: { ...MOCK_HOST_HEADERS, ...ownWindowHeaders(frame) },
      });
    }
    headers.set('content-security-policy', 'sandbox');
    return new Response(page, { status: up.status, headers });
  }
  // Bytes. Sandboxed all the same: an SVG or XML file opened by its address
  // is a document that runs its own script on this origin. A policy on a
  // script, a stylesheet or an event stream changes nothing about how it is
  // used as a subresource.
  headers.set('content-security-policy', 'sandbox');
  const empty = req.method === 'HEAD' || up.status === 204 || up.status === 304;
  return new Response(empty ? null : up.body, { status: up.status, headers });
}
