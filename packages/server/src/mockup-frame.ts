/**
 * A served mock runs in a sandboxed frame, and speaks to the board only
 * through the page that holds the frame.
 *
 * ── Why ──
 *
 * A mock is somebody's own HTML, usually agent-written, and it used to be
 * served on the board's origin beside the reader's session. Its scripts could
 * therefore do anything the reader could: post on another doc, answer another
 * ticket, open another doc's live socket. Measured on staging before this
 * existed, a mock planted six threads on a different doc, every one attributed
 * to the signed-in reader.
 *
 * ── The shape ──
 *
 * `/workspaces/<ws>/mockups/<id>` answers a small HOST page. It holds one
 * full-size iframe of the same address plus `?cw-frame=1`, and that FRAME
 * response carries `Content-Security-Policy: sandbox …`, so the mock gets an
 * opaque origin whether it is framed or visited directly. A browser sends
 * `Origin: null` from an opaque origin, and the server already refuses every
 * write and every socket carrying that (`browser-origin.ts`,
 * `routes/upgrade-stream.ts`). The widget inside the frame keeps working
 * because a bridge (`packages/widget/src/mock-bridge.ts`, injected first)
 * hands its board-bound fetch, WebSocket and EventSource calls to the host
 * (`mock-host.ts`), and the host makes only this mock's own calls
 * (`mock-relay-policy.ts`), with the reader's cookie.
 *
 * ── The stamp ──
 *
 * The host adds `x-cw-via: mock-frame` to every request it relays, and
 * `cw-via=mock-frame` to every socket it opens. The frame cannot set or strip
 * either: it cannot reach the server with credentials except through the host
 * (its own Origin is null), and the host builds the request itself, keeping
 * only `content-type` and `accept` from what the frame asked for. A page on
 * the board's own origin COULD send the header — but such a page is already
 * the reader's, and all it can do with the mark is make its own write look
 * less trustworthy. That asymmetry is why an advisory mark needs no signature.
 *
 * ── Why the frame's scripts are inlined ──
 *
 * Chrome does not send a SameSite=Lax cookie on a subresource request from an
 * opaque-origin frame (measured headless: the frame document carried the
 * cookie, its `<script src>` and `<img>` did not). Every cookie that gets a
 * browser past Cloudflare Access or a share session is Lax, so a frame that
 * loaded the widget by URL would get a sign-in redirect instead of a script.
 * So the frame fetches nothing from the board by itself: the bridge, the
 * widget, the live-update script and any board script or stylesheet the mock
 * names are written into the frame's own bytes (`injectFrameScripts` in
 * `mockup-frame-scripts.ts`), and the rest — voice feedback's script, a
 * round's page — comes through the host.
 *
 * ── Why the host's own script is inlined too ──
 *
 * It is what gives the frame its address, so the frame's request waits for
 * it. By URL it was a round trip of its own on every visit, and a cold one
 * also waited for the panel's stylesheets above it. Written into the head
 * ahead of them, it asks for the frame as soon as the page is parsed.
 */
import { extname } from 'node:path';
import type { WriteVia } from '@claude-workspaces/core';
import { MOCK_FRAME_PARAM } from '@claude-workspaces/core/page-thread-link';
import { accountSlot, accountTag } from './account-slot.ts';
import { NAV_BAR_H, NAV_RAIL_W, hostNav } from './board-host-nav.ts';
import { FRAME_GRANT_PARAM, FRAME_TICKET_PARAM } from './frame-ticket.ts';
import { escapeAttr, inlineSafe, readAsset } from './mockup-frame-scripts.ts';
import { NESTED_PARAM } from './nested-frame-token.ts';

/** Asks for a page's change stream rather than the page
 *  (`app-page-live/page-stream.ts`). */
export const PAGE_WATCH_PARAM = 'cw-watch';

/** The parameters that are the board's, and never the page's. */
const FRAME_PARAMS = new Set([
  MOCK_FRAME_PARAM,
  FRAME_TICKET_PARAM,
  FRAME_GRANT_PARAM,
  NESTED_PARAM,
  PAGE_WATCH_PARAM,
]);

/** The query parameter that asks for the mock itself rather than its host. */
export { MOCK_FRAME_PARAM };

/** The frame, not the host: `?cw-frame=1` and nothing else. */
export function isMockFrameRequest(url: URL): boolean {
  return url.searchParams.get(MOCK_FRAME_PARAM) === '1';
}

/**
 * What the mock may still do. Scripts, forms, `alert` and friends, popups
 * (which inherit the sandbox), and navigating the top page on a tap — which is
 * how a board link inside a mock opens the board. Never `allow-same-origin`:
 * that one flag would hand the mock the board's origin back.
 */
export const MOCK_FRAME_SANDBOX =
  'allow-scripts allow-forms allow-popups allow-modals allow-top-navigation-by-user-activation';

/**
 * The sandbox on the frame-only hostname (`frame-host.ts`): the same flags
 * plus `allow-same-origin`, which there grants the FRAME hostname's origin —
 * never the board's, which is a different hostname. A popup from there is an
 * ordinary tab, because a browser does not show a page with `ownWindowHeaders`
 * in a sandboxed one.
 */
export const FRAME_HOST_SANDBOX = `${MOCK_FRAME_SANDBOX} allow-popups-to-escape-sandbox allow-same-origin`;

/** The frame response's policy: sandboxed, and framed only by the board. */
export const MOCK_FRAME_CSP = `sandbox ${MOCK_FRAME_SANDBOX}; frame-ancestors 'self'`;

/**
 * A served FILE that is not a mock page — a non-HTML mock, a mounted file's
 * bytes — gets a bare sandbox: no scripts at all. An SVG carries script and
 * renders as a document when opened by address, which is the same class of
 * bug as the mock page.
 *
 * Not for PDF: Chrome refuses to render a sandboxed PDF, and a PDF's script
 * runs in the viewer rather than on this origin.
 */
export function fileSandboxHeaders(path: string): Record<string, string> {
  if (extname(path).toLowerCase() === '.pdf') return {};
  return { 'content-security-policy': 'sandbox' };
}

/** `resp` with `extra` set on its headers — a served file's own response. */
export function withHeaders(resp: Response, extra: Record<string, string>): Response {
  for (const [k, v] of Object.entries(extra)) resp.headers.set(k, v);
  return resp;
}

/** The header the host sets on every request it relays out of the frame. */
export const WRITE_VIA_HEADER = 'x-cw-via';
/** The same mark on a socket, which cannot carry a header from a browser. */
export const WRITE_VIA_SOCKET_PARAM = 'cw-via';

/** The mark on a relayed request, or none. Only the one known value counts. */
export function writeViaOf(req: Request): WriteVia | undefined {
  return req.headers.get(WRITE_VIA_HEADER) === 'mock-frame' ? 'mock-frame' : undefined;
}

/** The mark on a relayed socket's address, or none. */
export function socketViaOf(url: URL): WriteVia | undefined {
  return url.searchParams.get(WRITE_VIA_SOCKET_PARAM) === 'mock-frame' ? 'mock-frame' : undefined;
}

/**
 * Whether a write may change `written` — a comment's words, or a thread's
 * anchor through its first comment. A relayed edit reaches only what was
 * itself written from inside the mock: voice feedback tidies and re-pins its
 * own comments there, and a mock's script must not rewrite words someone
 * typed on the board. Any other write is judged as it always was.
 */
export function mayTouchFrom(
  via: WriteVia | undefined,
  written: { via?: WriteVia } | undefined,
): boolean {
  return via === undefined || written?.via === 'mock-frame';
}

/** The frame's address, relative: the page's own query with the frame flag on. */
export function frameSrcFor(url: URL): string {
  const rest = searchWithoutFrameParam(url.search);
  return rest === '' ? `?${MOCK_FRAME_PARAM}=1` : `${rest}&${MOCK_FRAME_PARAM}=1`;
}

/**
 * `search` with every frame flag, frame ticket and nested token removed and
 * every other byte as the browser sent it. Re-serialising through `URLSearchParams` would re-encode the rest
 * (`,` becomes `%2C`, a bare `a` becomes `a=`), and a page that keeps its
 * state in the query reads its own string back.
 */
export function searchWithoutFrameParam(search: string): string {
  const parts = search
    .replace(/^\?/, '')
    .split('&')
    .filter((part) => {
      const name = queryParamName(part);
      return part !== '' && !FRAME_PARAMS.has(name);
    });
  return parts.length === 0 ? '' : `?${parts.join('&')}`;
}

/**
 * One `name=value` pair's name, decoded exactly as `URLSearchParams` decodes
 * it (`+` as a space, `%2D` as `-`). The ticket is READ through
 * `URLSearchParams`, so it must be REMOVED by the same reading: compared raw,
 * `cw%2Dft=<ticket>` is redeemed and still kept in the address.
 */
export function queryParamName(part: string): string {
  return new URLSearchParams(part).keys().next().value ?? '';
}

const TITLE = /<title[^>]*>([\s\S]*?)<\/title\s*>/i;

/** A ticket item the host may answer on the reader's behalf. */
export interface HostItem {
  taskId: string;
  reviewItemId: string;
}

/** The visitor's way back to the board: a fixed pill over the frame. */
const BOARD_LINK = (workspaceId: string): { style: string; anchor: string } => ({
  style:
    ':root{--cw-pill-bg:rgba(255,255,255,.94);--cw-pill-fg:#1f2328;--cw-pill-line:rgba(0,0,0,.14);' +
    '--cw-pill-shade:rgba(0,0,0,.12)}' +
    '.cw-board-link{position:fixed;top:8px;left:8px;z-index:2147483646;padding:4px 10px;' +
    'border-radius:999px;border:1px solid var(--cw-pill-line);background:var(--cw-pill-bg);' +
    'color:var(--cw-pill-fg);font:500 13px/18px system-ui,-apple-system,sans-serif;text-decoration:none;' +
    'box-shadow:0 1px 3px var(--cw-pill-shade)}' +
    // It stands at the bar's left, so the bar's title starts after it.
    '.cw-bar-title{padding-left:84px}',
  anchor:
    `<a class="cw-board-link" href="/workspaces/${escapeAttr(encodeURIComponent(workspaceId))}"` +
    ' aria-label="Back to the board">← Board</a>',
});

/**
 * The board's bar above the frame: the mock's title, and Comments on the
 * right, where a doc keeps it (the owner, 2026-10-29: "Can we put this in the
 * same place as for docs? Top bar on the right"). `mock-host.ts` runs the
 * button; the dot beside its label is steady, and its room is kept when it
 * is hidden so the label never moves.
 */
const BAR_STYLE =
  // The colors by job, so a theme changes these and no rule. `--cw-bar-page`
  // is the ground a mock with none of its own shows through to.
  ':root{--cw-bar-page:#fff;--cw-bar-bg:#fff;--cw-bar-fg:#1b1f23;--cw-bar-fg-soft:#57606a;' +
  '--cw-bar-line:#d1d5da;--cw-bar-active:#2e7dd7;--cw-bar-new:#5b3f8f}' +
  '.cw-bar{height:44px;box-sizing:border-box;display:flex;align-items:center;gap:8px;padding:0 6px 0 14px;' +
  'background:var(--cw-bar-bg);border-bottom:1px solid var(--cw-bar-line);font:13px/18px system-ui,-apple-system,sans-serif;color:var(--cw-bar-fg-soft)}' +
  '.cw-bar-title{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--cw-bar-fg);font-weight:600}' +
  '.cw-comments{min-height:36px;padding:0 12px;border:1px solid var(--cw-bar-line);border-radius:6px;background:var(--cw-bar-bg);color:var(--cw-bar-fg);' +
  'font:inherit;display:inline-flex;align-items:center;gap:6px;cursor:pointer}' +
  '.cw-comments:hover{border-color:var(--cw-bar-active)}' +
  '.cw-comments[aria-pressed=true]{border-color:var(--cw-bar-active);color:var(--cw-bar-active);' +
  'box-shadow:inset 0 0 0 1px var(--cw-bar-active)}' +
  '.cw-new{display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--cw-bar-new)}' +
  '.cw-new[hidden]{display:inline-block;visibility:hidden}' +
  // The mock's star (`doc-star.ts`, mounted by the lead-chat script): the
  // doc page's square, its outline filling when pressed, so nothing moves.
  '.doc-star{flex:0 0 auto;width:40px;height:36px;padding:0;border:1px solid var(--cw-bar-line);border-radius:6px;' +
  'background:var(--cw-bar-bg);color:var(--cw-bar-fg);display:inline-flex;align-items:center;justify-content:center;cursor:pointer}' +
  '.doc-star[hidden]{display:none}.doc-star svg{fill:none}' +
  '.doc-star[aria-pressed=true]{color:var(--cw-bar-active)}.doc-star[aria-pressed=true] svg{fill:currentColor}';

const BAR = (title: string): string =>
  `<div class="cw-bar" data-top-bar><span class="cw-bar-title">${title.replace(/</g, '&lt;')}</span>` +
  '<button class="cw-comments" data-cw-comments aria-pressed="false" title="Comments">' +
  '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"' +
  ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>' +
  '<span>Comments</span><span class="cw-new" data-cw-new hidden></span></button>' +
  `${accountSlot()}</div>`;

/** The bar above the frame (`BAR`), which the rail sits beside. */
const BAR_H = 44;
/** The bar and the frame make room for the board's nav (`board-host-nav.ts`). */
const NAV_ROOM =
  `@media (min-width:1101px){.cw-bar{margin-left:${NAV_RAIL_W}px}` +
  `iframe{margin-left:${NAV_RAIL_W}px;width:calc(100% - ${NAV_RAIL_W}px - var(--lc-dock-w,0px))}}` +
  `@media (max-width:1100px){iframe{height:calc(100% - ${BAR_H}px - ${NAV_BAR_H}px - env(safe-area-inset-bottom,0px))}}`;

/**
 * The host page: the board's bar and one frame under it, and for a share
 * visitor a link in the bar back to the mock's board. The owner's page draws
 * the board's nav beside the frame (`hostNav`), so neither sits over the
 * mock, and loads the coach's card, the lead chat and the app's stylesheets
 * for the panel's comments. Its script builds the frame, so it hands the
 * reader's name in first (`mock-host.ts`).
 */
export function renderMockHost(args: {
  workspaceId: string;
  docId: string;
  /** The mock's own bytes, read only for its `<title>`. */
  html: string;
  /** The tab: the board's name, then the doc's title or else the mock's. */
  workspaceName?: string | undefined;
  docTitle?: string | undefined;
  url: URL;
  items: HostItem[];
  /** A share visitor, admitted by the gate; draws the link to the board. */
  visitor: boolean;
  /** The coach card's script, on every page but a share visitor's. */
  coachHref?: string;
  /** The lead chat's script (`lead-chat-page.ts`), on the same pages, and
   *  the app's stylesheets for its panel's thread cards. */
  leadChatHref?: string;
  styleHrefs?: string[];
  /** The presence room's script (`presence-page.ts`), on a visitor's page only. */
  presenceHref?: string;
  /** The account chip's script (`account-slot.ts`), on every page. */
  accountHref?: string;
  /**
   * The frame-only hostname (`frame-host.ts`), when this page frames its
   * attachment there: the frame's address is the same path on that origin
   * with the board's frame ticket, and its sandbox adds `allow-same-origin`,
   * which there grants the frame hostname's origin and never the board's.
   * Unset, the frame is the opaque same-host one.
   */
  frame?: { origin: string; ticket: string } | null;
  /** What the ticket grants, in one word, for a page that may ask for its
   *  frame without one (`widget/src/mock-frame-address.ts`). */
  ticketKind?: 'voice' | 'read';
  /** The widget's build, for the host's script. Without it the page names
   *  the script by its address. */
  widgetDist?: string | null;
  /** Monitoring's tags (`sentryHeadTags`), first in the head so that they
   *  hold an error the host's script throws. */
  headTags?: string;
}): string {
  const title = TITLE.exec(args.html)?.[1]?.trim() ?? '';
  const boardLink = args.visitor
    ? BOARD_LINK(args.workspaceId)
    : (({ style, html }) => ({ style: style + NAV_ROOM, anchor: html }))(
        hostNav(args.workspaceId, { dock: !!args.leadChatHref }),
      );
  const items = JSON.stringify(args.items.map((i) => [i.taskId, i.reviewItemId]));
  const sandbox = args.frame ? FRAME_HOST_SANDBOX : MOCK_FRAME_SANDBOX;
  // Both addresses say what the page would grant, so that the ticket's
  // redirect ends at the other one and the browser keeps one copy.
  const kind = args.frame ? args.ticketKind : undefined;
  const bare =
    `${args.frame?.origin ?? ''}${args.frame ? args.url.pathname : ''}${frameSrcFor(args.url)}` +
    (kind ? `&${FRAME_GRANT_PARAM}=${kind}` : '');
  const src = args.frame
    ? `${bare}&${FRAME_TICKET_PARAM}=${encodeURIComponent(args.frame.ticket)}`
    : bare;
  const plain = kind ? ` data-plain-src="${escapeAttr(bare)}" data-ticket-kind="${kind}"` : '';
  const page = (href: string | undefined, mark: string, extra = ''): string =>
    href
      ? `<script type="module" src="${escapeAttr(href)}" ${mark}` +
        ` data-workspace-id="${escapeAttr(args.workspaceId)}" data-doc-id="${escapeAttr(args.docId)}"${extra}></script>`
      : '';
  const name = args.docTitle?.trim() || title;
  const css = args.leadChatHref && !args.visitor ? (args.styleHrefs ?? []) : [];
  const styles = css.map((h) => `<link rel="stylesheet" href="${escapeAttr(h)}">`).join('');
  const coach = args.visitor ? '' : page(args.coachHref, 'data-coach-page');
  const leadChat = args.visitor
    ? ''
    : page(args.leadChatHref, 'data-lead-chat-page', ` data-doc-title="${escapeAttr(name)}"`);
  const presence = args.visitor ? page(args.presenceHref, 'data-presence-page') : '';
  const hostJs = readAsset(args.widgetDist ?? null, 'mock-host.js');
  const hostScript =
    `<script${hostJs === null ? ' src="/widget/mock-host.js"' : ''}` +
    ` data-workspace-id="${escapeAttr(args.workspaceId)}" data-doc-id="${escapeAttr(args.docId)}"` +
    ` data-items="${escapeAttr(items)}">${hostJs === null ? '' : inlineSafe(hostJs)}</script>`;
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    // `<` escaped: a browser ends <title> at `</title/>`, which TITLE does not
    // stop at, on this unsandboxed page. Entities still read as written.
    `<title>${(args.workspaceName ? `${args.workspaceName} · ${name} · Workspaces` : title).replace(/</g, '&lt;')}</title>` +
    // Both ahead of the stylesheet links: a script after one waits for it.
    (args.headTags ?? '') +
    hostScript +
    styles +
    '<style>html,body{margin:0;height:100%;overflow:hidden;background:var(--cw-bar-page);-webkit-text-size-adjust:100%}' +
    `iframe{border:0;width:100%;height:calc(100% - ${BAR_H}px);display:block}${BAR_STYLE}${boardLink.style}</style></head><body>` +
    boardLink.anchor +
    BAR(title) +
    `<iframe data-cw-mock-frame sandbox="${sandbox}" allow="microphone; geolocation"` +
    ` title="${escapeAttr(title || 'Mock')}" data-src="${escapeAttr(src)}"${plain}></iframe>` +
    coach +
    leadChat +
    presence +
    (args.accountHref ? accountTag(args.accountHref) : '') +
    '</body></html>'
  );
}

/** Headers for the host page. It names bundle URLs, so it is never stored. */
export const MOCK_HOST_HEADERS: Record<string, string> = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  // The host is the board's own page and is framed by nobody.
  'content-security-policy': "frame-ancestors 'self'",
};
