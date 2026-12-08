import {
  type Anchor,
  type AnchorContext,
  type FeedbackClient,
  STATUS_COLORS,
  type Thread,
  type User,
  connect,
  resolveUser,
} from '@claude-workspaces/core';
import { dockStyles } from '@claude-workspaces/core/review-dock-styles';
import { widgetStyles } from './styles.ts';
import {
  askIfSignInRequired,
  authedPost,
  httpBase,
  loadStoredAuth,
  updateAuthUi,
  validateStoredAuth,
} from './widget-auth.ts';
import { placeCards } from './widget-card.ts';
import { type DockItem, deepLinkThread, readLinkedItems, renderDockInto } from './widget-dock.ts';
import { pageBarHeight, watchPageBar } from './widget-page-bar.ts';
import {
  IGNORE_ATTR,
  TAG,
  enterFeedbackMode,
  exitFeedbackMode,
  isInOwnChrome,
  toggleFeedbackMode,
} from './widget-picker.ts';
import { restoreDraft } from './widget-restore.ts';
import { screenBox } from './widget-screen.ts';
import {
  type PinPosition,
  type ThreadRow,
  placePopover,
  positionPins,
  renderThreadsInto,
} from './widget-threads.ts';

/**
 * <claude-feedback-widget> web component
 *
 * Usage:
 *   <script type="module" src="/widget.esm.js"></script>
 *   <script>
 *     FeedbackWidget.init({
 *       serverUrl: 'wss://host.example',  // optional; defaults to same host
 *       workspaceId: 'w-abc123',          // REQUIRED — the board this doc is on
 *       docId: 'my-mockup',
 *       user: null,                       // omit/null → resolved from the browser
 *     });
 *   </script>
 */

export interface WidgetOpts {
  serverUrl?: string;
  /**
   * The board this doc is on — attribute form `workspace-id`. REQUIRED.
   *
   * Every resource the server owns is addressed under the board that owns it,
   * so a doc id on its own is not an address any more. The widget used to send
   * `/y/<docId>` and `/api/docs/<docId>/…`, and the server filed a new mockup
   * under whichever board it picked as a default — a doc could land on a board
   * nobody named.
   *
   * A missing one FAILS LOUDLY rather than defaulting: the widget renders a
   * visible error in place of the launcher and opens no socket. The quiet
   * alternative was considered and rejected — an embed that silently posts
   * comments onto a board the author did not choose is the failure this
   * cutover exists to remove, and it is invisible until someone goes looking
   * for feedback that never arrived.
   *
   * The cost is accepted and known: an embed snippet already pasted into a
   * host page we do not control breaks until its `workspace-id` is added.
   */
  workspaceId: string;
  docId: string;
  user?: string | null;
  /**
   * Initial page/view context. If omitted, the widget auto-captures
   * `location.pathname + location.search + location.hash` and updates
   * it on history navigation. Pass an explicit `view` to declare
   * dynamic UI state ("modal=settings", "tab=billing") so comments
   * anchored in that view don't leak onto the base page.
   */
  context?: AnchorContext;
  /**
   * Whose localStorage identity the widget adopts.
   *
   * `'widget'` (the default) namespaces the identity under `cfw:`, because on a
   * third-party page the widget is a guest and must not read or write the host
   * site's keys.
   *
   * `'host'` reads the UNPREFIXED keys — the ones `ensureUserIdentity` in the
   * workspaces-app/board uses. Set it only when the widget is embedded in one of
   * OUR OWN surfaces, where the page has already asked the person who they are:
   * there, two namespaces mean one page holds two identities for one human, and
   * the widget posts as "Anonymous <animal>" on a board that greets the same
   * person by name.
   */
  identityScope?: 'widget' | 'host';
  /**
   * Offer workspace sign-in on this embed EVEN WHEN the workspace does not
   * require it — attribute form `auth-offer`.
   *
   * Sign-in has two triggers, and this is the optional one. The other is
   * the workspace itself: when it refuses unsigned writes (the server's
   * `requireSignInToWrite`, on by default since the owner decision on the
   * security row, 2026-09-02) AND this browser cannot already make one,
   * the embed offers the popup-token handshake — asked once on load via
   * `GET /api/auth/session`, which answers both halves, and again as the
   * backstop when a write comes back `sign_in_required`. Both halves,
   * because a Cloudflare Access visitor passes the gate with no token at
   * all and must not be told to sign in. Without the
   * offer, flipping that flag would have silently refused every comment
   * from every mockup and dev page, with nothing on screen that could fix
   * it. `auth-offer` keeps meaning what it meant: on an OPEN workspace a
   * plain embed shows no auth UI and adopts no stored token, and this
   * attribute is how a dev server asks for the offer anyway, so comments
   * carry a real name rather than an anonymous one.
   *
   * The boundary that has not moved: the token the handshake mints is kept
   * in the HOST PAGE's localStorage (see AUTH_TOKEN_KEY), which every
   * script on that origin can read — a third-party tag, an XSS, an
   * extension scoped to the page. On a developer's own dev server and on a
   * mockup the workspace serves itself, those scripts are the developer's
   * own. On a page whose scripts are not all yours it is a bearer
   * credential handed to strangers: do not embed there, with or without
   * this attribute. A workspace that requires sign-in has chosen "every
   * comment names its author" over "any page can post"; this is the cost
   * of that choice, and it is documented in the embedding skill.
   */
  authOffer?: boolean;
}

/** One speech bubble, three uses: the FAB icon, the feedback-mode cursor. */
const BUBBLE_PATH =
  'M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z';

// The host page and the claude-workspaces server normally live on different ports
// (e.g. Astro dev :4321 vs the server on :8788). The widget bundle is served
// by that same server, so its script origin is the right default for it.
// Captured at top-level evaluation time, when document.currentScript still
// points at the loading <script> tag.
const BUNDLE_ORIGIN: string | null = (() => {
  try {
    const s = document.currentScript as HTMLScriptElement | null;
    if (s?.src) return new URL(s.src).origin;
  } catch {}
  return null;
})();

function defaultServerUrl(): string {
  // Built from protocol and host, never `location.origin`: a served mock runs
  // this inline in a frame sandboxed without allow-same-origin, whose origin
  // is "null" while its protocol and host still name the board's server.
  // `slice(4)` of "http:" is ":" and of "https:" is "s:", so ws: or wss:.
  return (
    BUNDLE_ORIGIN?.replace(/^http/, 'ws') ?? `ws${location.protocol.slice(4)}//${location.host}`
  );
}

/** The widgets connected on this page, and how many have asked for the history patch (it runs on the first). */
const onPage = new Set<FeedbackWidgetEl>();
let patched = 0;

export class FeedbackWidgetEl extends HTMLElement {
  shadow: ShadowRoot;
  client: FeedbackClient | null = null;
  user: User | null = null;
  private initialized = false;
  opts: WidgetOpts & { serverUrl: string; user: string | null } = {
    serverUrl: '',
    workspaceId: '',
    docId: '',
    user: null,
  };
  currentContext: AnchorContext = {};
  feedbackMode = false;
  modeCleanup: (() => void) | null = null;
  hoverEl: HTMLElement | null = null;
  private overlay: HTMLDivElement | null = null;
  pinLayer: HTMLDivElement | null = null;
  private panelOpen = false;
  activeThread: string | null = null;
  threadPositions = new Map<string, PinPosition>();
  /** The panel's thread list, once `mic.js` has mounted it
   *  (`widget-page-list.ts`); each render hands it what it read. */
  listHook: ((rows: ThreadRow[], open: (t: Thread) => void) => void) | null = null;
  private observer: MutationObserver | null = null;
  private statusEl: HTMLElement | null = null;
  private rafId: number | null = null;
  /** When the position loop may stop: `SETTLE_MS` after the last sign that
   *  something on the page moved. */
  private settleUntil = 0;
  private vvHandler: (() => void) | null = null;
  private barStop: (() => void) | null = null;
  showResolved = false;
  /** The popup-token, when this embed offers auth and a person signed in. */
  authToken: string | null = null;
  /** This browser must sign in before it can write — learned on load (the
   *  workspace refuses unsigned writes and does not already accept this
   *  browser's) or from a 401. */
  signInToWrite = false;
  /** The post that sign-in interrupted, re-run once the token arrives. */
  retryAfterSignIn: (() => void) | null = null;
  authUser: User | null = null;
  /** The identity the browser had before sign-in — restored on sign-out. */
  anonUser: User | null = null;
  authPopup: Window | null = null;
  signInOrigin?: string;
  authMsgHandler: ((ev: MessageEvent) => void) | null = null;
  /**
   * The thread a `?thread=` deep link asked to be opened on, until the dock
   * has one to open. Held rather than acted on at init: the threads arrive
   * over the socket, so at init there is nothing yet to open.
   */
  pendingDockThread: string | null = null;
  /** Ticket items that link this page, read once from the page at init. */
  linkedItems: DockItem[] = [];

  constructor() {
    super();
    this.shadow = this.attachShadow({ mode: 'open' });
    // Keyboard events are `composed`: a keystroke typed into the shadow-DOM
    // composer bubbles OUT of the shadow root and reaches host-page document
    // listeners — and a page that preventDefaults ' ' for a play/pause
    // shortcut (media players, slide decks, most dev servers) then cancels
    // every space typed into a comment. Stop key events that originate in the
    // widget's own editable controls at the shadow boundary. Scoped to those
    // controls only: with feedback mode armed but nothing focused, the host
    // keeps all its shortcuts. The widget's own Escape handler still runs —
    // it captures on window, upstream of this bubble-phase stop.
    const shieldKeys = (ev: Event) => {
      const t = ev.target;
      if (t instanceof HTMLElement && t.matches('input, textarea, select')) ev.stopPropagation();
    };
    for (const type of ['keydown', 'keypress', 'keyup'] as const) {
      this.shadow.addEventListener(type, shieldKeys);
    }
  }

  init(opts: WidgetOpts): void {
    if (this.initialized) return;
    this.initialized = true;
    // First, so even the alert below knows where the screen is.
    this.wireVisualViewport();
    // Loud, before anything else runs: no socket, no launcher, no identity —
    // just a visible box saying what is missing. See WidgetOpts.workspaceId
    // for why this is not a default.
    if (typeof opts.workspaceId !== 'string' || opts.workspaceId.trim() === '') {
      this.renderMisconfigured('workspace-id');
      return;
    }
    this.opts.workspaceId = opts.workspaceId.trim();
    this.opts.docId = opts.docId;
    this.opts.user = opts.user ?? null;
    this.opts.serverUrl = opts.serverUrl ?? defaultServerUrl();
    // Identity keys only. `cfw:showResolved` is a widget-local UI preference
    // and stays namespaced in both scopes — sharing it would let the widget
    // collide with a host key that means something else.
    const idPrefix = opts.identityScope === 'host' ? '' : 'cfw:';
    this.user = resolveUser(this.opts.user ?? null, {
      get: (k) => localStorage.getItem(`${idPrefix}${k}`),
      set: (k, v) => localStorage.setItem(`${idPrefix}${k}`, v),
    });
    this.anonUser = this.user;
    this.opts.authOffer = opts.authOffer === true;
    if (this.opts.authOffer) loadStoredAuth(this);
    this.showResolved = localStorage.getItem('cfw:showResolved') === '1';
    this.currentContext = {
      url: currentUrl(),
      ...(opts.context?.view ? { view: opts.context.view } : {}),
    };
    this.pendingDockThread = deepLinkThread(location.search);
    this.linkedItems = readLinkedItems(document);
    this.wireHistoryListeners();
    this.renderShell();
    this.connect();
    this.startObserver();
    restoreDraft(this);
    if (this.opts.authOffer) void validateStoredAuth(this);
    void askIfSignInRequired(this);
  }

  // Auto-initialize from HTML attributes. Lets the canonical "drop in a tag +
  // a script" pattern just work without a separate init() call. The element
  // upgrades on parse, connectedCallback fires once the parser has set
  // attributes, and we derive opts from them. Programmatic FeedbackWidget.init
  // remains supported and is idempotent thanks to the flag in init().
  connectedCallback(): void {
    if (this.initialized) return;
    const docId = this.getAttribute('doc-id');
    if (!docId) return;
    // `?? ''` rather than an early return: an absent board is a MISCONFIGURED
    // embed, and init() is what says so on the page. Returning here would
    // reproduce the silence this attribute exists to end.
    const opts: WidgetOpts = { docId, workspaceId: this.getAttribute('workspace-id') ?? '' };
    const user = this.getAttribute('user');
    if (user !== null) opts.user = user;
    const serverUrl = this.getAttribute('server-url');
    if (serverUrl) opts.serverUrl = serverUrl;
    const view = this.getAttribute('view');
    if (view) opts.context = { view };
    // `identity-scope="host"` — see WidgetOpts.identityScope. Short version for
    // whoever lands here debugging a namespace collision: the `cfw:` prefix
    // exists because the widget is normally a GUEST on someone else's page and
    // must not read or write their keys. Our own board is the one surface where
    // it isn't a guest, and there the prefix splits one human into two
    // identities on a single page.
    //
    // Opt-in rather than "detect our own origin", deliberately: an embed that
    // does not ask for it keeps the `cfw:` namespace byte-for-byte, so no page
    // already running the widget can have its identity change underneath it.
    if (this.getAttribute('identity-scope') === 'host') opts.identityScope = 'host';
    // Presence-only, like every boolean HTML attribute. See WidgetOpts.
    if (this.hasAttribute('auth-offer')) opts.authOffer = true;
    this.init(opts);
  }

  /**
   * Update the current page/view context at runtime. Merges into the
   * existing context — pass `{ view: undefined }` to clear the view.
   * Call this:
   *   - when opening/closing a modal, drawer, or other transient surface
   *   - when your SPA changes "mode" in a way pathname doesn't capture
   *   - after a route change if your router doesn't use pushState
   * The `url` field is auto-managed from `location`; you normally only
   * need to touch `view`.
   */
  setContext(partial: Partial<AnchorContext>): void {
    const next: AnchorContext = {};
    const url = 'url' in partial ? partial.url : this.currentContext.url;
    const view = 'view' in partial ? partial.view : this.currentContext.view;
    if (url) next.url = url;
    if (view) next.view = view;
    this.currentContext = next;
    this.scheduleRender();
  }

  getContext(): AnchorContext {
    return { ...this.currentContext };
  }

  // Mobile Safari overlays the URL bar on top of `position: fixed` content
  // when the layout viewport is taller than the visual viewport. Without this
  // the FAB hides behind the URL bar on first paint until the user scrolls.
  // The same fix handles iOS keyboard pop-up moving the visual viewport up,
  // and the page's own bottom bar, which the controls stand on rather than
  // cover (`widget-page-bar.ts`).
  private wireVisualViewport(): void {
    if (this.vvHandler) return;
    const vv = window.visualViewport;
    if (!vv) return;
    // In a mock's frame the host page says how much of the frame is on screen
    // (`widget-screen.ts`), because a keyboard there never resizes this one.
    const update = () => {
      const s = screenBox() ?? vv;
      this.kickPositions();
      placePopover(this);
      const overlap = Math.max(0, innerHeight - s.height - s.offsetTop);
      this.style.setProperty('--cw-vv-bottom', `${Math.round(overlap) + pageBarHeight(s)}px`);
      // The screen's edges, for --cw-edge in styles.ts.
      this.style.setProperty('--cw-vv-left', `${s.offsetLeft}px`);
      this.style.setProperty('--cw-vv-right', `${s.offsetLeft + s.width}px`);
    };
    this.vvHandler = update;
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
    window.addEventListener('cw-view', update);
    this.barStop = watchPageBar(update);
    update();
  }

  // One patch per page, whatever number of widgets come and go on it: a doc
  // page swaps docs in place, removing one widget and adding the next, and a
  // patch per widget left every removed one wrapping pushState and listening
  // for popstate for the life of the tab. The patch tells the widgets still
  // connected (`onPage`); `disconnectedCallback` takes a widget out.
  private wireHistoryListeners(): void {
    onPage.add(this);
    if (patched++) return;
    const emit = () => {
      for (const w of onPage) w.setContext({ url: currentUrl() });
    };
    window.addEventListener('popstate', emit);
    window.addEventListener('hashchange', emit);
    // Patch pushState/replaceState so SPAs that change routes without
    // firing popstate still refresh context.
    for (const name of ['pushState', 'replaceState'] as const) {
      const orig = history[name].bind(history);
      history[name] = (...args: [unknown, string, string | URL | null | undefined]) => {
        const ret = orig(...args);
        emit();
        return ret;
      };
    }
  }

  disconnectedCallback(): void {
    onPage.delete(this);
    try {
      exitFeedbackMode(this);
    } catch {}
    try {
      this.client?.close();
    } catch {}
    // None of these throw on a live window, so they run bare — every
    // try/catch here shipped in the bundle, against a hard byte budget.
    this.observer?.disconnect();
    this.overlay?.remove();
    if (this.rafId != null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    // A page change's render waits 500ms; one still waiting would fire after
    // the widget left the page, and after a test's window was torn down.
    clearTimeout(this.renderTimer);
    this.renderTimer = 0;
    this.pendingRender = false;
    for (const t of MOVE_EVENTS) window.removeEventListener(t, this.kickPositions, true);
    if (this.authMsgHandler) {
      window.removeEventListener('message', this.authMsgHandler);
      this.authMsgHandler = null;
    }
    const vv = window.visualViewport;
    if (this.vvHandler && vv) {
      vv.removeEventListener('resize', this.vvHandler);
      vv.removeEventListener('scroll', this.vvHandler);
      window.removeEventListener('cw-view', this.vvHandler);
    }
    this.barStop?.();
  }

  /**
   * `/workspaces/<ws>/docs/<docId>` — the address of the doc this embed is on.
   *
   * One builder for the three thread routes below and the socket above, for
   * the same reason `doc-path.ts` has one in the app: four hand-built prefixes
   * is four places to forget the board.
   */
  private docPath(): string {
    return (
      `/workspaces/${encodeURIComponent(this.opts.workspaceId)}` +
      `/docs/${encodeURIComponent(this.opts.docId)}`
    );
  }

  /**
   * What an embed missing a required attribute shows instead of the launcher.
   *
   * In the light DOM and unstyled by the widget's own sheet on purpose: the
   * shell that would carry those styles is never rendered on this path, and a
   * developer who has just pasted a snippet needs to SEE the problem on the
   * page rather than find it in a console they may not have open. Placed
   * from the screen's edges (`--cw-edge` in styles.ts, spelled out because
   * that sheet is not here), so a page wider than a phone keeps it in view.
   */
  private renderMisconfigured(attribute: string): void {
    const box = document.createElement('div');
    box.setAttribute('role', 'alert');
    box.style.cssText =
      'position:fixed;right:16px;bottom:calc(16px + var(--cw-vv-bottom,0px));' +
      'margin-right:max(0px,100% - var(--cw-vv-right,100%));z-index:2147483647;max-width:320px;' +
      'padding:12px 14px;border:2px solid #b42318;border-radius:8px;background:#fff5f4;' +
      'color:#7a271a;font:13px/1.45 system-ui,sans-serif';
    box.textContent =
      `claude-workspaces widget: missing \`${attribute}\`. ` +
      'Add it to the <claude-feedback-widget> tag or the init() call: a doc is found by its board.';
    this.shadow.appendChild(box);
  }

  // --- Connect ---

  private connect(): void {
    // The server seeds meta (type, sourceUrl) before the WS upgrade, so the
    // widget never needs to write meta itself — avoids the multi-client race
    // where two widgets both observe an empty meta and both transact.
    const qs = new URLSearchParams({
      type: 'mockup',
      sourceUrl: location.href,
    });
    const url = `${this.opts.serverUrl}${this.docPath()}/y?${qs.toString()}`;
    // The token rides the socket as its one subprotocol. The tailnet door
    // refuses a socket without a board token, and the server ignores the
    // reader's cookie on any socket from another origin, so on a localhost
    // dev server the board token is what lets the first socket create a
    // new page's doc where sign-in is required. A dead token gets the
    // handshake refused; `connect` then tries once without it, which opens
    // read-only as a socket with no token always has.
    this.client = connect(url, () => this.authToken ?? undefined);
    this.client.onStatus((s) => {
      if (this.statusEl) {
        this.statusEl.textContent =
          s === 'open' ? 'online' : s === 'connecting' ? 'connecting…' : 'offline';
        this.statusEl.className = `status status-${s}`;
      }
    });
    const threadsMap = this.client.ydoc.getMap('threads');
    threadsMap.observeDeep(() => this.scheduleRender());
    this.client.onReady(() => this.scheduleRender());
  }

  // --- Shell UI (Shadow DOM) ---

  private renderShell(): void {
    const style = document.createElement('style');
    // Two sheets, one <style>: the dock shares no selector with the comment
    // chrome, so order between them is free and the split is only about size.
    style.textContent = widgetStyles + dockStyles;
    this.shadow.appendChild(style);

    // Above the FAB: the way into the thread list, now that the FAB itself
    // arms feedback mode instead of opening a panel.
    const listBtn = document.createElement('button');
    listBtn.className = 'fab-list';
    listBtn.title = 'Comment threads';
    listBtn.innerHTML =
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h10"/></svg>';
    listBtn.addEventListener('click', () => this.togglePanel());
    this.shadow.appendChild(listBtn);

    const fab = document.createElement('button');
    fab.className = 'fab';
    fab.title = 'Give feedback — click anything to comment';
    fab.setAttribute('aria-pressed', 'false');
    fab.innerHTML =
      `<svg class="fab-icon fab-icon-bubble" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${BUBBLE_PATH}"/></svg>` +
      '<span class="fab-icon fab-icon-close">×</span>';
    fab.addEventListener('click', () => toggleFeedbackMode(this));
    this.shadow.appendChild(fab);

    const panel = document.createElement('div');
    panel.className = 'panel';
    panel.innerHTML =
      '<header class="panel-header">' +
      '<div class="title">Feedback</div>' +
      '<span class="status status-connecting">connecting…</span>' +
      '<button class="icon-btn close-panel" title="Close">×</button>' +
      '</header>' +
      '<div class="panel-actions">' +
      '<button class="primary pick-btn">Comment on element…</button>' +
      '<div class="me"></div>' +
      '</div>' +
      '<div class="panel-threads"></div>';
    this.shadow.appendChild(panel);

    this.statusEl = panel.querySelector('.status') as HTMLElement;
    updateAuthUi(this);

    panel.querySelector('.close-panel')?.addEventListener('click', () => this.togglePanel(false));
    panel.querySelector('.pick-btn')?.addEventListener('click', () => enterFeedbackMode(this));

    // Make the pin overlay in the light DOM so pins can use page coords
    this.overlay = document.createElement('div');
    this.overlay.setAttribute(IGNORE_ATTR, '');
    this.overlay.className = 'cfw-overlay';
    this.overlay.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483646;';
    document.body.appendChild(this.overlay);

    this.pinLayer = document.createElement('div');
    this.pinLayer.setAttribute(IGNORE_ATTR, '');
    this.pinLayer.style.cssText = 'position:absolute;inset:0;pointer-events:none;';
    this.overlay.appendChild(this.pinLayer);

    this.injectLightStyles();
  }

  togglePanel(force?: boolean): void {
    const panel = this.shadow.querySelector('.panel') as HTMLElement | null;
    if (!panel) return;
    const open = force ?? !this.panelOpen;
    this.panelOpen = open;
    panel.classList.toggle('open', open);
  }

  /** `false` when the server refused it — the caller keeps the composer, and
   *  the typed comment, so signing in and pressing Post again is all it takes.
   *  Discarding it on a refusal would lose the very thing the sign-in prompt
   *  is asking the person to come back and finish. */
  async postNewThread(anchor: Anchor, text: string): Promise<boolean> {
    const res = await authedPost(this, `${httpBase(this)}${this.docPath()}/threads`, () => ({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ author: this.user, text, anchor }),
    }));
    return res.ok;
  }

  /** `false` when the server refused it — see `postNewThread`. */
  async postReply(threadId: string, text: string): Promise<boolean> {
    const res = await authedPost(
      this,
      `${httpBase(this)}${this.docPath()}/threads/${encodeURIComponent(threadId)}/comments`,
      () => ({
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ author: this.user, text }),
      }),
    );
    return res.ok;
  }

  /**
   * Answer a review item docked on this page — `false` when the server
   * refused it, so the modal can keep the words and say so.
   *
   * The same route the doc page answers through, deliberately: `text` is
   * always the verbatim answer and `optionId` only records which offered
   * option those words came from. A second door onto "answered" would be a
   * second definition of it.
   */
  async postAnswer(
    threadId: string,
    commentId: string,
    text: string,
    optionId?: string,
  ): Promise<boolean> {
    const res = await authedPost(
      this,
      `${httpBase(this)}${this.docPath()}/threads/${encodeURIComponent(threadId)}/answer`,
      () => ({
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          author: this.user,
          text,
          commentId,
          ...(optionId !== undefined ? { optionId } : {}),
        }),
      }),
    );
    return res.ok;
  }

  async setStatus(threadId: string, status: 'open' | 'resolved'): Promise<void> {
    const action = status === 'resolved' ? 'resolve' : 'reopen';
    await authedPost(
      this,
      `${httpBase(this)}${this.docPath()}/threads/${encodeURIComponent(threadId)}/${action}`,
      () => ({ method: 'POST' }),
    );
  }

  // --- Light-DOM styles (pins, overlay) ---

  private injectLightStyles(): void {
    if (document.getElementById('cfw-light-styles')) return;
    const s = document.createElement('style');
    s.id = 'cfw-light-styles';
    s.setAttribute(IGNORE_ATTR, '');
    // The cursor is the mode indicator (a speech bubble, tail on the pointer
    // tip). `!important` on every element so the host page's own cursor
    // styles — pointer on links, text on inputs — don't flicker it away.
    const bubbleCursor = `url('data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><path d="${BUBBLE_PATH}" fill="%232e7dd7" stroke="white" stroke-width="1.5"/></svg>') 3 21`;
    // Written minified, a rule a line: the build minifies only the `styles*.ts`
    // sheets, and whitespace here would ship to every host page.
    //
    // The last rule: in the mode, a mock's version chevrons are looked through.
    // They rest in the bottom-left corner over whatever the page keeps there —
    // a left rail's last button — and a tap on them could not anchor a comment
    // to it. Out of the mode they take taps again and step the rounds. The
    // buttons too, and important, so a host page's own button rule cannot
    // turn them back on.
    s.textContent =
      // A pin is ONE shape, a teardrop whose tip is the spot it marks
      // (`positionPins` puts the box's 22,33 there), inside a 44px box a finger
      // can take. Orange is open; white ringed in green is resolved; a white
      // eye in the orange is an open review item on the thread.
      '.cfw-pin{position:absolute;pointer-events:auto;width:44px;height:44px;transform:translate(-22px,-33px);cursor:pointer}' +
      `.cfw-pin:before{content:"";position:absolute;left:12px;top:9px;width:20px;height:20px;box-sizing:border-box;border-radius:50% 50% 50% 0;transform:rotate(-45deg);box-shadow:0 1px 4px #0006;background:${STATUS_COLORS.open};border:2px solid #fff}` +
      `.cfw-pin[data-state=resolved]:before{background:#fff;border:2.5px solid ${STATUS_COLORS.resolved}}` +
      `.cfw-pin[data-state=review]:before{background:radial-gradient(#fff 3.5px,${STATUS_COLORS.open} 4px)}` +
      // Dimmed: made on this page with other controls set.
      '.cfw-pin[data-dim]{opacity:.5}' +
      `body.cfw-feedback-mode,body.cfw-feedback-mode *{cursor:${bubbleCursor},crosshair!important}` +
      'body.cfw-feedback-mode [data-cw-mock-versions],body.cfw-feedback-mode [data-cw-mock-versions] *{pointer-events:none!important}';
    document.head.appendChild(s);
  }

  // --- DOM observer to reposition / reresolve pins ---

  private pendingRender = false;
  private renderWait = 0;
  private renderTimer = 0;

  /**
   * The render loop's one entry point. Kept as a method after
   * `widget-threads.ts` was extracted, because the element is the surface
   * everything the widget does is still reachable through — the panel test
   * drives a render by calling it.
   */
  renderThreads(): void {
    renderThreadsInto(this);
    renderDockInto(this);
    this.kickPositions();
  }

  /**
   * Keep pins and cards on their elements, every frame, until `SETTLE_MS`
   * pass with nothing moving. The loop used to run every frame for as long as
   * the page was open, which woke an idle board or doc on every frame of the
   * display. Every sign of movement the old loop existed for
   * restarts it: a page mutation, a scroll in any container, a resize, a
   * transition or animation starting or ending, an image loading, input.
   */
  kickPositions = (): void => {
    this.settleUntil = performance.now() + SETTLE_MS;
    if (this.rafId != null || !this.isConnected) return;
    const tick = () => {
      positionPins(this);
      placeCards(this);
      this.rafId = performance.now() < this.settleUntil ? requestAnimationFrame(tick) : null;
    };
    this.rafId = requestAnimationFrame(tick);
  };

  /** Render on a frame at least `wait` ms from now, unless one is already
   *  waiting: that one renders whatever has changed by then. A sooner ask
   *  (a thread changed) does not wait behind a page's 500ms one. */
  scheduleRender(wait = 0): void {
    if (this.pendingRender && !(wait < this.renderWait && this.renderTimer)) return;
    clearTimeout(this.renderTimer);
    this.pendingRender = true;
    this.renderWait = wait;
    this.renderTimer = window.setTimeout(() => {
      this.renderTimer = 0;
      requestAnimationFrame(() => {
        this.pendingRender = false;
        this.renderThreads();
      });
    }, wait);
  }

  private startObserver(): void {
    this.observer = new MutationObserver((records) => {
      // Skip records that originated inside our own chrome (overlay, pin layer,
      // injected style tag, the host element itself). Otherwise the widget's
      // own writes re-enter renderThreads → infinite loop on any host that
      // also mutates the DOM (HMR, animations, etc).
      for (const r of records) {
        if (!r.target || isInOwnChrome(r.target)) continue;
        this.kickPositions();
        // Only an added or removed node re-renders: class, style and text
        // changes on the host page don't change anchor resolvability, but
        // they can move an element, so they restart the position loop. At
        // most once per RENDER_GAP_MS: a render re-reads every thread, and a page mutating
        // every frame (an editor being typed in, a grammar extension's own
        // nodes) rendered every frame. Under 113 threads the main thread was
        // busy for whole seconds.
        if (r.type === 'childList') {
          this.scheduleRender(RENDER_GAP_MS);
          return;
        }
      }
    });
    this.observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
    });
    // A scroll in any container, captured: the loop's frame runs after the
    // scroll steps of the same frame, so a pin keeps up with its element.
    for (const t of MOVE_EVENTS) {
      window.addEventListener(t, this.kickPositions, { passive: true, capture: true });
    }
    this.kickPositions();
  }
}

/** The least time between renders a page's own mutations ask for. */
const RENDER_GAP_MS = 500;

/** How long the position loop runs after the last sign of movement. */
const SETTLE_MS = 1000;

/** Window events, captured from anywhere on the page, that can move an
 *  element a pin or card stands on. `load` captures every image's. */
const MOVE_EVENTS =
  'resize scroll load transitionrun transitionend animationstart animationend pointerdown pointermove keydown input'.split(
    ' ',
  );

// --- Public FeedbackWidget global ---

declare global {
  interface Window {
    FeedbackWidget?: typeof FeedbackWidget;
    /** A mic is mounted on this page, or a bundle that will mount one has
     *  loaded. Set by `voice/voice-loader.ts` and by the injector in
     *  `widget-mic-inject.ts`, which is the only reader. Declared here
     *  because both of those reach this module and neither reaches the
     *  other. */
    cwMic?: boolean;
  }
}

// Register the custom element on bundle load — independent of any init() call.
// This way an HTML-author who drops `<claude-feedback-widget doc-id="...">`
// into a page gets the element upgraded immediately; connectedCallback then
// auto-inits from attributes. The script-tag-plus-init pattern still works.
if (!customElements.get(TAG)) customElements.define(TAG, FeedbackWidgetEl);

const FeedbackWidget = {
  /** Install + start the widget. Safe to call multiple times (idempotent). */
  init(opts: WidgetOpts): FeedbackWidgetEl {
    const existing = document.querySelector(TAG) as FeedbackWidgetEl | null;
    if (existing) {
      existing.init(opts);
      return existing;
    }
    const el = document.createElement(TAG) as FeedbackWidgetEl;
    el.setAttribute(IGNORE_ATTR, '');
    document.body.appendChild(el);
    el.init(opts);
    return el;
  },
  version: '0.0.1',
} as const;

if (typeof window !== 'undefined') {
  window.FeedbackWidget = FeedbackWidget;
}

export { FeedbackWidget };
export default FeedbackWidget;

function currentUrl(): string {
  return location.pathname + location.search + location.hash;
}
