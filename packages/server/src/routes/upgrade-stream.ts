/**
 * ── Upgrade and stream: this request wants a connection, not a response ──
 *
 * Blocks answering one question. Websocket upgrades — Recall dialling us
 * with a bot's words, a doc's live meeting audio, `/y/` editing and an attached
 * app's own socket — and three SSE openers — one agent's whole watch set, one
 * workspace's thread events, one doc's. Every one of them ends with a
 * long-lived connection rather than a body, and every one of them has to
 * decide at the handshake what that connection is allowed to do, because
 * there is no second chance: a websocket is authorized ONCE, at its upgrade.
 *
 * That is why the gates are in here rather than left behind. `shareId`,
 * `shareMember` and `readOnly` are stamped onto the socket at the upgrade so
 * the revocation sweeps can find an open connection later and close it —
 * see the comments on the `/audio/` upgrade, which is the one that spends
 * money while it is open. Moving a gate out of this file, or above the
 * upgrade it guards, breaks that.
 *
 * Composed the way A18 was: a factory of long-lived values, with the address
 * and the admitted visitor passed per call. Nothing the handlers read per
 * request is hoisted to factory time — `docStore`, the meeting sessions and the
 * SSE bus are all read through their stores on each call, and
 * `browserProvedNobody` arrives per request because it closes over the
 * request that is being decided.
 *
 * ── The return contract: three outcomes, not two ──
 *
 * A18 could return `Response | null` because every one of its blocks either
 * answered or declined. This run has a third outcome that Bun spells as a
 * hole in the type system: **a successful upgrade returns `undefined` from
 * `fetch`**, because the socket has taken the connection over and there is
 * no response to send. So `Response | undefined | null` would have three
 * meanings across two nullish values, and the obvious `if (answered) return
 * answered;` at the call site would silently treat a live socket as a
 * fall-through and answer the 404.
 *
 * `StreamOutcome` makes that a compile error instead. Null still means "no
 * block here claimed this address", exactly as it did in place; the other
 * two outcomes are named, and `createServer` is the one place that turns
 * `upgraded` into the `undefined` Bun wants. The run itself is unchanged —
 * it still returns a `Response`, or `undefined` for an upgrade, inside the
 * wrapper below.
 */
import type { DocType, User } from '@claude-workspaces/core';
import { APP_STATE_TOKEN_PARAM, APP_STATE_VERB } from '@claude-workspaces/core/app-state';
import { APP_VOICE_TOKEN_PARAM, APP_VOICE_VERB } from '@claude-workspaces/core/app-voice';
import { ownerDisplayNames, ownerIdentityIds } from '../actor-identity.ts';
import {
  type AgentWatches,
  SHARED_AGENT_IDS,
  SHARED_IDENTITY_ERROR,
  SHARED_IDENTITY_MESSAGE,
  isValidAgentId,
} from '../agent-watches.ts';
import { appWriterOf } from '../app-proxy.ts';
import { appStateBelowEdit, appStateViewerRole, refuseAppState } from '../app-state/gate.ts';
import type { AppStateTokenCheck } from '../app-state/token.ts';
import { refuseAppVoice } from '../app-voice/gate.ts';
import { authorizeAgentCaller } from '../auth/agent-token.ts';
import { isSnapshotRead, noSnapshot, snapshotResponse } from '../board-first-reads.ts';
import type { DocStore, LiveDoc } from '../doc-store.ts';
import type { SocketEditor } from '../edit-sessions.ts';
import { currentEventOrigin } from '../event-origin.ts';
import type { IdentityRecord } from '../identities.ts';
import type { OriginPolicy } from '../middleware/browser-origin.ts';
import { crossOriginCredentials, isAllowedBrowserOrigin } from '../middleware/browser-origin.ts';
import { type ShareTarget, isLoopbackAddress } from '../middleware/host-guard.ts';
import { isBrowserRequest, signInRequiredBody } from '../middleware/write-gate.ts';
import { socketViaOf } from '../mockup-frame.ts';
import { parseMuxCursor } from '../mux-cursor.ts';
import type { ParkedComments } from '../parked-comments.ts';
import { type PresenceRoster, type PresenceStamp, presenceUserFor } from '../presence-identity.ts';
import type { RecallMeetingRelay } from '../recall-meeting.ts';
import {
  type AccessRole,
  type RolesMode,
  type SocketAccess,
  mayEditDocs,
} from '../share/board-access.ts';
import { visitorFrame } from '../share/redact-board-events.ts';
import type { UpgradeData } from '../socket-handlers.ts';
import { channelForWatchKey, openAgentMuxStream } from '../sse-mux.ts';
import { type SseBus, openSseStream } from '../sse.ts';
import type { TaskStore } from '../tasks.ts';
import { matchWorkspaceRoute, safeDecodeSegment } from '../workspace-path.ts';
import { isAppSocketRequest, openAppSocket } from './app-socket.ts';

/** The id a reconnecting SSE client last saw: the `Last-Event-ID` header a
 *  native EventSource sends back by itself once frames carry `id:` lines,
 *  else the `lastEventId` query param for hand-rolled fetch-stream consumers
 *  (the MCP watch loop). Absent/empty → a fresh subscription, no replay. */
function sseLastEventId(req: Request, url: URL): string | undefined {
  const v = req.headers.get('last-event-id') ?? url.searchParams.get('lastEventId');
  return v ? v : undefined;
}

/** What the upgrade and stream routes read. Every member is long-lived; the
 *  request, its address and the admitted visitor arrive per call. */
export interface UpgradeStreamContext {
  /** The Bun server, narrowed to the one method these routes call. It is a
   *  forward reference — `Bun.serve` has not returned when this factory is
   *  composed — and it is narrowed so this module can take a connection over
   *  and nothing else. */
  server: {
    upgrade: (
      req: Request,
      options: { data: UpgradeData; headers?: Record<string, string> },
    ) => boolean;
  };
  /** Doc store: what an address resolves to, and whether it exists at all. */
  docStore: DocStore;
  /** The boards, for whether a workspace-level stream has a channel. */
  taskStore: TaskStore;
  /** The event bus every SSE stream here subscribes against. */
  sse: SseBus;
  /** One agent's durable watch set, which is what the agent-level stream
   *  fans out and what `onWatchSetChanged` re-reads. */
  agentWatches: AgentWatches;
  /** Sends an agent its queued comments when its stream joins a board. */
  parkedComments: Pick<ParkedComments, 'offer'>;
  /** Whether a watched key still addresses something, so a stale watch does
   *  not open a channel for a doc that is gone. */
  watchKeyExists: (key: string) => boolean;
  /** The bot relay that mints and forgets the per-bot tokens the `/recall/`
   *  upgrade authenticates against. */
  recallRelay: RecallMeetingRelay;
  /** The origin policy for THIS request, for the two upgrades that must run
   *  their own Origin check because CORS does not apply to websockets. */
  policyFor: (req: Request) => OriginPolicy;
  /** Whether this deployment gates writes on a proven identity. The `/y/`
   *  and `/audio/` upgrades are write surfaces the method-keyed gate cannot
   *  see, because an upgrade is a GET. */
  requireSignInToWrite: boolean;
  /** The docId shape check every address-taking block runs first. */
  isValidDocId: (id: string) => boolean;
  /** An address resolved to the canonical doc id, for the mux channel map. */
  canonicalDocId: (addressed: string) => string;
  /** Files a doc under a board — the widget's own creation path, which is
   *  the doc socket's upgrade for a mockup. `requested` is the board the
   *  canonical path named. */
  fileUnderBoardWorkspace: (docId: string, requested?: string) => void;
  /** The four-word role a person holds on a board (`board-membership.ts`),
   *  stamped on every doc and board socket and sent to it at connect. */
  boardAccessOf: (workspaceId: string, email: string | null, isVisitor: boolean) => AccessRole;
  /** Whether a board's narrow roles are enforced, read per frame. */
  rolesModeOf: (workspaceId: string) => RolesMode;
  /**
   * Which boards hold this member — THE SAME function
   * `middleware/workspace-scope.ts` runs for every REST route, injected here
   * rather than reimplemented.
   *
   * These three sockets are the middleware's documented exception, and it is
   * not an oversight: an SSE open and a websocket upgrade are TAKEN OVER
   * rather than answered, so every gate a long-lived connection has must be
   * decided at its handshake, above the chain position the middleware runs
   * at. What the exception must not become is a second membership RULE —
   * that is the thing the whole cutover exists to delete. So the position
   * differs and the function does not.
   */
  workspacesOfMember: (collection: string, memberId: string) => readonly string[];
  /** The JSON responder, so a refusal here is spelled as a route's. */
  j: (status: number, body: unknown) => Response;
  /** The request's SOCKET peer address, never a header. Long-lived here
   *  rather than passed per call, the same shape `opsRoutesCtx` uses: it
   *  closes over the Bun server, which is a forward reference at compose
   *  time and answers per request. */
  requestAddress: (req: Request) => string | undefined;
  /** The key the agent stream's `at1` bearer verifies under. */
  agentTokenKey: () => string;
  /** Whether the agent stream REFUSES a caller that presents no token. Off
   *  during the deprecation window; `CW_REQUIRE_AGENT_TOKEN` flips it. */
  requireAgentToken: boolean;
  /** Logs the deprecation-window warning, once per agent id per route. */
  warnLegacyAgentCaller: (agentId: string, route: string) => void;
  /** Whether a token opens doc `docId`'s app voice socket on board
   *  `workspaceId` (`app-voice/token.ts`). */
  appVoiceToken: (
    token: string | null,
    workspaceId: string,
    docId: string,
  ) => { ok: true } | { ok: false; reason: string };
  /** Whether a token opens doc `docId`'s app state socket, and for whom
   *  (`app-state/token.ts`). */
  appStateToken: (token: string | null, workspaceId: string, docId: string) => AppStateTokenCheck;
  /** The frame-only hostname's origin, or null when it is not configured. */
  frameOrigin: string | null;
  /** How a stream opened off this machine (through the tunnel, or from a
   *  peer that is not loopback) sees each frame: the lead's ask feed without
   *  its local-only asks (`offBoxAskView` in `ask-feed.ts`). Undefined
   *  drops the frame from that stream. */
  offBoxView: (
    payload: { event: string } & Record<string, unknown>,
  ) => { event: string } | undefined;
  /** Who an unproven writable loopback presence socket is (the owner), which
   *  proven ids are agents, and which names a guest may not show. Absent in
   *  a test's fake context: the owner registry, no agents, no members. */
  presenceRoster?: PresenceRoster;
}

const REGISTRY_ROSTER: PresenceRoster = {
  owner: () => ({
    id: ownerIdentityIds().at(-1) ?? 'owner',
    name: ownerDisplayNames()[0] ?? 'Owner',
  }),
  isAgent: () => false,
};

/** The address this request is asking about, and what admission proved. */
export interface UpgradeStreamRequest {
  req: Request;
  url: URL;
  pathname: string;
  /** The admitted visitor, or null on a local request. Read to refuse the
   *  agent-level stream and to redact the workspace one — never to decide
   *  admission, which `request-admission.ts` has already done. */
  visitor: ShareTarget | null;
  /** What authorized this request, carried onto the socket so the revocation
   *  sweeps can find it again. */
  visitorShareId: string | null;
  visitorMemberKey: string | null;
  /** The Access address admission proved, or null — what the socket's role
   *  is read for. */
  accessEmail?: string | null;
  /** Whether this request comes from a browser that has proven nobody.
   *  Passed rather than hoisted: it closes over the request being decided,
   *  and the widget-token identity it reads is resolved per request. */
  browserProvedNobody: () => boolean;
  /** The identity this request PROVED, or null — never a body's claim. What
   *  a doc editing socket is stamped with so its edits can be attributed. */
  provenAuthor: () => User | null;
  /** Whether this request's person proof — the Access email or the signed
   *  session cookie, never a body, a widget token or an agent token — names
   *  the owner. Stamped on a spoken-reply socket: "Claude, …" in a meeting
   *  answers only the owner (`spoken-reply/meeting-ask.ts`). */
  ownerProven: () => boolean;
  /** Whether this request's person proof names anybody at all. */
  anyoneProven: () => boolean;
  /** The board token and origin admission let this request in through the
   *  tailnet widget door with, or null. A door socket opens read-only and
   *  carries the pair, so the sweep can hang up once the token is dead. */
  widgetDoorGrant: { token: string; origin: string } | null;
  /** Whether a widget board token (`wt2`) on this request proved a
   *  person. A token is bound to the page origin it was minted for, so it is
   *  the credential a widget on another origin brings, where a cookie is not. */
  widgetTokenProved: boolean;
  /** The person this request's cookie or Access assertion proved, or null.
   *  Never a widget token, an agent token or a body: the person-level stream
   *  opens on this alone. Absent: nobody. */
  personProof?: () => IdentityRecord | null;
  /** Whether an agent's board token (`at2`/`at3`) admitted this request. */
  boardAgent?: boolean;
  /** The board an agent's door held this request to, or null. A board's own
   *  unix socket sets it with no token at all, and takes no upgrade. */
  leadBoard?: string | null;
  /** The Access address of a visitor admitted as a board member, or null:
   *  the same value an app's write is judged by (`appWriteRefusal`). */
  appMember?: string | null;
}

/**
 * What this run did with the address.
 *
 * `null` — no block here claimed it, so the caller carries on exactly as the
 * run did in place. `response` — an answer to send, whether that is a
 * refusal or an opened SSE stream. `upgraded` — the socket has taken the
 * connection over, and `fetch` must return `undefined`. `dialing` — an app's
 * socket, which opens only once its dev server has answered, so the outcome
 * is one of the other two, later.
 */
export type StreamOutcome =
  | null
  | { kind: 'response'; response: Response }
  | { kind: 'upgraded' }
  | { kind: 'dialing'; outcome: Promise<SettledStream> };

/** A stream outcome that needs nothing more awaited. */
export type SettledStream = { kind: 'response'; response: Response } | { kind: 'upgraded' };

const settledStream = (answered: Response | undefined): SettledStream =>
  answered === undefined ? { kind: 'upgraded' } : { kind: 'response', response: answered };

export interface UpgradeStream {
  serveUpgradeAndStreamRoutes: (addressed: UpgradeStreamRequest) => StreamOutcome;
}

/** What a writable editing socket carries about the browser behind it: the
 *  proven identity, and the device this request's origin context read. */
function editorOf(user: User | null): SocketEditor | null {
  const { device } = currentEventOrigin();
  if (!user && !device) return null;
  return { ...(user ? { user } : {}), ...(device ? { device } : {}) };
}

export function createUpgradeStream(ctx: UpgradeStreamContext): UpgradeStream {
  const {
    server,
    docStore,
    taskStore,
    sse,
    agentWatches,
    watchKeyExists,
    recallRelay,
    policyFor,
    requireSignInToWrite,
    isValidDocId,
    canonicalDocId,
    fileUnderBoardWorkspace,
    boardAccessOf,
    rolesModeOf,
    workspacesOfMember,
    j,
    requestAddress,
    agentTokenKey,
    requireAgentToken,
    warnLegacyAgentCaller,
    appVoiceToken,
    appStateToken,
    frameOrigin,
    offBoxView,
  } = ctx;
  const roster = ctx.presenceRoster ?? REGISTRY_ROSTER;

  /** Whether this stream leaves the machine: through the tunnel, or to a
   *  socket peer that is not loopback. */
  const offBox = (req: Request): boolean =>
    req.headers.has('cf-ray') || !isLoopbackAddress(requestAddress(req));

  /**
   * `/workspaces/<ws>/docs/<docId>/<verb>` — the three long-lived
   * connections a doc has, read out of a canonical path.
   *
   * ONE parser for all three, and it answers the membership question with
   * `workspacesOfMember` — the same function every REST route reaches through
   * `middleware/workspace-scope.ts`. See that dep's comment for why the
   * POSITION differs here and the rule does not.
   *
   * `undefined` when the path is not this shape at all. A `{ refusal }` when
   * it is this shape and the board or the doc does not answer for it: 404
   * with no detail either way, so a doc id that turns out to be real learns
   * nothing from being real — the same posture the middleware takes on the
   * same question.
   */
  const docSocket = (
    pathname: string,
    verb: string,
    find: (id: string) => LiveDoc | undefined = (id) => docStore.get(id),
  ): { docId: string; workspaceId: string } | { refusal: Response } | undefined => {
    const match = pathname.match(new RegExp(`^/workspaces/([^/]+)/docs/([^/]+)/${verb}$`));
    if (!match) return undefined;
    const workspaceId = safeDecodeSegment(match[1] ?? '');
    const addressed = safeDecodeSegment(match[2] ?? '');
    if (!isValidDocId(addressed)) return { refusal: j(400, { error: 'bad docId' }) };
    // The canonical id, because `ws.data.docId` is re-resolved on every frame
    // and a socket opened by alias would otherwise sync a doc of its own.
    const docId = find(addressed)?.docId ?? addressed;
    // A doc that EXISTS and is held by a different board is refused here.
    //
    // A doc that exists nowhere is NOT — it is handed on, and each caller
    // decides: the editing socket creates it when the widget names a mockup
    // type (its whole creation path is this upgrade), and the other two 404.
    // Refusing an unknown id here would make the one route that legitimately
    // addresses a doc before it exists unreachable, and it would leak
    // nothing to close: an id no store knows tells a caller only what they
    // already typed.
    const known = find(docId) !== undefined;
    if (known && !workspacesOfMember('docs', docId).includes(workspaceId)) {
      return { refusal: j(404, { error: 'not-found' }) };
    }
    return { docId, workspaceId };
  };

  const serveUpgradeAndStreamRoutes = ({
    req,
    url,
    pathname,
    visitor,
    visitorShareId,
    visitorMemberKey,
    accessEmail,
    browserProvedNobody,
    provenAuthor,
    ownerProven,
    anyoneProven,
    widgetDoorGrant,
    widgetTokenProved,
    appMember,
    personProof,
    boardAgent,
    leadBoard = null,
  }: UpgradeStreamRequest): StreamOutcome => {
    // A page on another origin sends the reader's cookie with every socket it
    // opens: a dev server on another port is same-site, and a handshake has
    // no `credentials: 'omit'`. The REST write gate refuses such a write
    // (`crossOriginCredentialedWrite`). A socket is judged as though the
    // cookie and the Access assertion were not there, so it gets what a
    // socket with no sign-in gets: read-only where sign-in is required, and
    // no author, owner or editor named from them. A widget token is the
    // credential such a page does bring, so a socket that carries one is
    // judged by it as before. The app voice socket below keeps the raw
    // values: its credential is its own token, and a sign-in there can only
    // refuse.
    const cookieIgnored = (): boolean =>
      !widgetTokenProved &&
      widgetDoorGrant === null &&
      crossOriginCredentials(req.headers, policyFor(req));
    const provedNobody = (): boolean => cookieIgnored() || browserProvedNobody();
    const socketAuthor = (): User | null => (cookieIgnored() ? null : provenAuthor());
    // Owner proof comes only from the cookie or the Access assertion, never
    // from a widget token or a door grant. So it is refused whenever those
    // crossed origins, even on a socket the token lets through: the token
    // passed the origin rule, and the cookie beside it did not.
    const socketOwnerProven = (): boolean =>
      !crossOriginCredentials(req.headers, policyFor(req)) && ownerProven();
    // Who every peer sees this socket's presence as: never what the page
    // announces (`presence-identity.ts`).
    // The share key is the one a visitor's comments are named under
    // (`request-attribution.ts`), so presence and comments agree.
    const presenceUser = (readOnly: boolean): PresenceStamp =>
      presenceUserFor({
        proven: socketAuthor(),
        isAgent: roster.isAgent,
        shareKey: visitor ? (visitorShareId ?? visitor.workspaceId ?? '') : null,
        readOnly,
        offBox: offBox(req),
        owner: roster.owner,
        ...(roster.reservedName ? { reservedName: roster.reservedName } : {}),
      });
    // The role a doc or board socket is told at connect and judged by on
    // every write (`socket-write-gate.ts`). Read once, here: a role change
    // hangs the socket up (`routes/workspace-members.ts`).
    const socketAccess = (workspaceId: string): SocketAccess => ({
      role: boardAccessOf(workspaceId, accessEmail ?? null, visitor !== null),
      workspaceId,
      mode: () => rolesModeOf(workspaceId),
    });
    /** A member below edit on the board this request was served as, on a
     *  board that enforces roles: their write-only sockets only listen. */
    const visitorBelowEdit = (): boolean => {
      const board = visitor?.workspaceId;
      if (board === undefined) return false;
      return !mayEditDocs(socketAccess(board).role) && rolesModeOf(board) === 'enforce';
    };
    // The run itself, unchanged from the position it held in `route()`:
    // a `Response` to send, `undefined` for a socket that took over, and
    // the trailing `null` for the fall-through. The wrapper below is the
    // only place those three become the named outcome.
    const answered = ((): Response | undefined | null | Promise<Response | undefined> => {
      // --- WebSocket upgrade: Recall dialling US with a bot's words ---
      //
      // NO Origin check, unlike `/audio/` and `/y/` below. That guard exists
      // because a browser will open a socket from any page the user visits
      // and hand it the data regardless of CORS. This caller is a vendor's
      // backend: there is no origin, and requiring one would refuse every
      // real connection. The unguessable per-bot token in the path is the
      // authentication — 128 CSPRNG bits, one bot, forgotten when that
      // bot's meeting ends (see RecallMeetingRelay's mintToken).
      if (pathname.startsWith('/recall/')) {
        const token = decodeURIComponent(pathname.slice('/recall/'.length));
        // Shape-checked before it is looked up so a lookup is never the
        // thing that distinguishes a malformed token from an unknown one.
        if (!/^[0-9a-f]{32}$/.test(token) || !recallRelay.acceptsToken(token)) {
          return j(404, { error: 'unknown endpoint' });
        }
        const upgraded = server.upgrade(req, {
          data: { docId: '', token, kind: 'recall' as const },
        });
        if (!upgraded) return new Response('upgrade required', { status: 426 });
        return undefined;
      }

      // --- WebSocket upgrade: a doc's live meeting audio ---
      // `/workspaces/<ws>/docs/<docId>/audio`, which was `/audio/<docId>`.
      //
      // Same guard as the editing socket below and for the same reason: CORS
      // does not apply to websockets, so without the Origin check any page
      // the user visits could open a microphone relay against any doc — and
      // this one spends money while it is open.
      const audio = docSocket(pathname, 'audio');
      if (audio) {
        if ('refusal' in audio) return audio.refusal;
        if (!isAllowedBrowserOrigin(req.headers.get('origin'), policyFor(req))) {
          return j(403, { error: 'origin_not_allowed' });
        }
        const { docId } = audio;
        // Unlike the editing socket, this never conjures a doc: a meeting
        // belongs to a doc that already exists, and auto-creating one here
        // would let a typo start a billed session against a doc nobody can
        // find. The membership check above has already refused an id no board
        // holds, so this is the narrower "and it is live" half.
        if (!docStore.get(docId)) return j(404, { error: 'doc not found' });
        // The SAME sign-in decision `/y/` makes two branches down, for a
        // surface that is write-only: a meeting opens a billed engine
        // session and writes transcript and notes into the doc, and the
        // method-keyed write gate cannot see it because a websocket
        // upgrade is a GET. Carried rather than refused at the handshake
        // so the strip can render the reason (meeting-protocol.ts refuses
        // the `start` frame); an upgrade refused here reaches the page as
        // a bare error event with no body to show.
        // And a commenter's or read-only member's: what is said in a meeting
        // is transcribed for agents, so its frames are an edit
        // (`socket-role-rules.ts`).
        const audioReadOnly = (requireSignInToWrite && provedNobody()) || visitorBelowEdit();
        const upgraded = server.upgrade(req, {
          data: {
            docId,
            kind: 'audio' as const,
            // WHAT AUTHORIZED THIS SOCKET, carried for its life, exactly as
            // `/y/` carries it below. A websocket is authorized once at its
            // upgrade, so revoking a share, removing a member and throwing
            // the sharing master switch all have to be able to find the
            // connections that grant opened. Without these two the sweeps
            // closed the editor and left an open microphone running a
            // billed transcription session against a doc the person may no
            // longer read. `DocStore.fanout.trackShareSocket` is the other half: this
            // socket is in no doc's `conns` for a sweep to walk.
            ...(visitorShareId ? { shareId: visitorShareId } : {}),
            ...(visitorMemberKey ? { shareMember: visitorMemberKey } : {}),
            ...(audioReadOnly ? { readOnly: true } : {}),
            // Who this socket PROVED it is, so the same person can take their
            // own meeting back from an older socket (`meeting-takeover.ts`).
            // Proof only: Access, the session cookie, the widget token.
            author: socketAuthor(),
          },
        });
        if (!upgraded) return new Response('upgrade required', { status: 426 });
        return undefined;
      }

      // `/workspaces/<ws>/docs/<docId>/voice` — voice feedback on a page
      // (`voice-feedback-relay.ts`). The meeting socket's guards, and one
      // more: share visitors are refused outright. A session spends a
      // transcription engine and the model on the owner's keys, and a visitor
      // who could talk into it would be spending them — the rule the comment
      // routes keep with `generate: !visitor`. Trusted-local in the route table.
      const voice = docSocket(pathname, 'voice');
      if (voice) {
        if ('refusal' in voice) return voice.refusal;
        if (visitor) return j(403, { error: 'not available to share visitors' });
        if (!isAllowedBrowserOrigin(req.headers.get('origin'), policyFor(req))) {
          return j(403, { error: 'origin_not_allowed' });
        }
        if (!docStore.get(voice.docId)) return j(404, { error: 'doc not found' });
        const upgraded = server.upgrade(req, {
          data: {
            docId: voice.docId,
            workspaceId: voice.workspaceId,
            kind: 'voice' as const,
            // Carried, not refused here, so the page can say why — as above.
            ...(requireSignInToWrite && provedNobody() ? { readOnly: true } : {}),
            // WHAT AUTHORIZED THIS SOCKET, for the same reason `/y` carries
            // it: the door checks the board token once, at the upgrade, so
            // without this the sweep could not find a recorder left running
            // for a person whose token has expired, whose identity has been
            // archived, or who has been taken off the board. This is the
            // socket that spends a transcription engine while it is open,
            // and `socket-handlers.ts` tracks it because it joins no doc's
            // `conns` for a sweep to walk.
            ...(widgetDoorGrant ? { widgetDoorGrant } : {}),
            // Who a note the server writes after the page has gone is by:
            // the identity this upgrade proved, ranked as the thread routes
            // rank it. None proven, the page's own claim at \`start\` is
            // used, as a typed comment's body is (\`voice-feedback-relay.ts\`).
            author: socketAuthor(),
            ...(socketViaOf(url) ? { via: socketViaOf(url) } : {}),
          },
        });
        if (!upgraded) return new Response('upgrade required', { status: 426 });
        return undefined;
      }

      // `/workspaces/<ws>/docs/<docId>/app-voice` — a mock's or an app's own
      // voice and ears (`app-voice/`). The page asking is an opaque frame
      // whose Origin is `null` like every sandboxed page's, so the credential
      // is the doc-scoped token the server wrote into that frame for the
      // owner, never the Origin (`app-voice/gate.ts`). Trusted-local in the
      // route table, so a share visitor is refused at the host guard as well.
      const appVoice = docSocket(pathname, APP_VOICE_VERB);
      if (appVoice) {
        if ('refusal' in appVoice) return appVoice.refusal;
        const origin = req.headers.get('origin');
        const refused = refuseAppVoice({
          visitor: visitor !== null,
          ownerProven: ownerProven(),
          anyoneProven: anyoneProven(),
          origin,
          originAllowed: origin !== null && isAllowedBrowserOrigin(origin, policyFor(req)),
          frameOrigin,
          token: appVoiceToken(
            url.searchParams.get(APP_VOICE_TOKEN_PARAM),
            appVoice.workspaceId,
            appVoice.docId,
          ),
        });
        if (refused) return j(refused.status, { error: refused.error });
        if (!docStore.get(appVoice.docId)) return j(404, { error: 'doc not found' });
        const upgraded = server.upgrade(req, {
          data: {
            docId: appVoice.docId,
            workspaceId: appVoice.workspaceId,
            kind: 'app-voice' as const,
            ...(widgetDoorGrant ? { widgetDoorGrant } : {}),
          },
        });
        if (!upgraded) return new Response('upgrade required', { status: 426 });
        return undefined;
      }

      // `/workspaces/<ws>/docs/<docId>/app-state` — an attached app's shared
      // state (`app-state/`). The frame's token is the credential, as app
      // voice's is; every reader is handed one, and a share visitor's says
      // `view`. Writes need the token's `edit` AND the reader's level as it is
      // now, so a member demoted since the frame was served only reads.
      const appState = docSocket(pathname, APP_STATE_VERB);
      if (appState) {
        if ('refusal' in appState) return appState.refusal;
        const origin = req.headers.get('origin');
        const token = appStateToken(
          url.searchParams.get(APP_STATE_TOKEN_PARAM),
          appState.workspaceId,
          appState.docId,
        );
        const refused = refuseAppState({
          origin,
          originAllowed: origin !== null && isAllowedBrowserOrigin(origin, policyFor(req)),
          frameOrigin,
          token,
        });
        if (refused || !token.ok) return j(refused?.status ?? 401, { error: refused?.error });
        if (!docStore.get(appState.docId)) return j(404, { error: 'doc not found' });
        const mustSignIn = requireSignInToWrite && provedNobody();
        // Read at the upgrade and again by the relay before every write and
        // refresh, so a role or roles-mode change reaches an open socket.
        const roleNow = () =>
          appStateViewerRole({
            visitor: visitor !== null,
            member: visitorMemberKey !== null,
            belowEdit:
              visitor !== null &&
              appStateBelowEdit(
                socketAccess(appState.workspaceId).role,
                rolesModeOf(appState.workspaceId),
              ),
            mustSignIn,
            // The frame hostname refuses every upgrade (`frameGate`), so a
            // socket here is the board's own or one its host page relays, and
            // proves its reader by its own cookie.
            frameGrant: null,
          });
        const now = roleNow();
        const upgraded = server.upgrade(req, {
          data: {
            docId: appState.docId,
            workspaceId: appState.workspaceId,
            kind: 'app-state' as const,
            appViewer: token.viewer,
            canWrite: token.role === 'edit' && now === 'edit',
            stillMayWrite: () => roleNow() === 'edit',
            ...(visitorShareId ? { shareId: visitorShareId } : {}),
            ...(visitorMemberKey ? { shareMember: visitorMemberKey } : {}),
            ...(widgetDoorGrant ? { widgetDoorGrant } : {}),
          },
        });
        if (!upgraded) return new Response('upgrade required', { status: 426 });
        return undefined;
      }

      // `/workspaces/<ws>/voice/converse` — the board mic's spoken reply
      // (`spoken-reply/relay.ts`). The doc voice socket's guards, for the
      // same reason: a session spends Soniox, ElevenLabs or Gemini on the
      // owner's keys, so share visitors are refused outright and a browser
      // origin is checked because CORS does not apply to websockets.
      // Trusted-local in the route table.
      const converse = pathname.match(/^\/workspaces\/([^/]+)\/voice\/converse$/);
      if (converse) {
        if (visitor) return j(403, { error: 'not available to share visitors' });
        if (!isAllowedBrowserOrigin(req.headers.get('origin'), policyFor(req))) {
          return j(403, { error: 'origin_not_allowed' });
        }
        const workspaceId = safeDecodeSegment(converse[1] ?? '');
        if (!taskStore.getWorkspace(workspaceId)) return j(404, { error: 'not-found' });
        const upgraded = server.upgrade(req, {
          data: {
            docId: '',
            workspaceId,
            kind: 'spoken' as const,
            ...(requireSignInToWrite && provedNobody() ? { readOnly: true } : {}),
            ...(socketOwnerProven() ? { ownerProven: true } : {}),
            ...(widgetDoorGrant ? { widgetDoorGrant } : {}),
            author: socketAuthor(),
          },
        });
        if (!upgraded) return new Response('upgrade required', { status: 426 });
        return undefined;
      }

      // --- WebSocket upgrade: an attached app's own socket ---
      // `/workspaces/<ws>/apps/<id>/<path>` with an `Upgrade` header, so a
      // framework's reload channel (Vite's HMR) reaches its dev server. Only
      // an upgrade is claimed: the same address without one is the app's page,
      // further down the chain. `routes/app-socket.ts` holds the gate.
      if (isAppSocketRequest(req, pathname)) {
        return openAppSocket(
          { server, docStore, isValidDocId, workspacesOfMember, taskStore, policyFor, j },
          {
            req,
            url,
            pathname,
            writer: appWriterOf(visitor !== null, appMember ?? null),
            mustSignIn: requireSignInToWrite && provedNobody(),
            // A frame sent to an app is an edit (`socket-role-rules.ts`), so
            // a commenter or read-only member's app socket only listens.
            belowEdit: visitorBelowEdit(),
            shareId: visitorShareId,
            shareMember: visitorMemberKey,
          },
        );
      }

      // --- WebSocket upgrade: the BOARD's own room ---
      // `/workspaces/<ws>/y`, which was `/y/ws:<workspaceId>`.
      //
      // The board doc is `ws:<id>` in the store and always will be — that is
      // the id the CRDT is keyed on. What changed is the ADDRESS: the board
      // was named inside a doc id in a segment the guard could not read as a
      // board, so the one board-scoped socket on the server was the one path
      // no board rule applied to. Now it is the board's own address with the
      // socket as a verb under it, and `shareScopeAllows` judges its first
      // segment exactly as it judges every other board path.
      const boardRoom = matchWorkspaceRoute(pathname, 'y');
      // Who may have a doc's bytes over HTTP (`?snapshot=1`) as well as over
      // its socket: a person's page, and no agent or token.
      const personsPage =
        !boardAgent && leadBoard === null && !widgetTokenProved && widgetDoorGrant === null;
      if (boardRoom) {
        if (!isAllowedBrowserOrigin(req.headers.get('origin'), policyFor(req))) {
          return j(403, { error: 'origin_not_allowed' });
        }
        if (!isValidDocId(boardRoom.workspaceId)) return j(400, { error: 'bad workspaceId' });
        // A board room exists for a board OR for a review with member docs —
        // the same wider question `events:stream` asks below, and for the
        // same reason: task events and a review's thread events ride the one
        // channel. The doc is conjured on demand exactly as it was at
        // `/y/ws:<id>`: the board doc is server-owned and materializes when
        // the first client asks for it.
        const roomExists =
          taskStore.getWorkspace(boardRoom.workspaceId) !== undefined ||
          docStore.list().some((m) => m.workspaceId === boardRoom.workspaceId);
        if (!roomExists) return j(404, { error: 'workspace not found' });
        // `?snapshot=1`: the board page asking for the doc before its socket
        // (`board-first-reads.ts`). It is for a person's page, so a token or
        // an agent's grant, which only the socket's own rules cover, gets none.
        if (isSnapshotRead(req, url)) {
          if (!personsPage) return j(403, { error: 'socket_only' });
          const board = docStore.get(`ws:${boardRoom.workspaceId}`);
          return board ? snapshotResponse(board.ydoc) : j(404, { error: 'workspace not found' });
        }
        const roomReadOnly = requireSignInToWrite && provedNobody();
        // `?presence=1`: a doc or whiteboard page joining the room to say
        // where its person is. Same gate as the board's own socket; it is
        // handed the room's presence and none of the board's content.
        const presenceOnly = url.searchParams.get('presence') === '1';
        const upgraded = server.upgrade(req, {
          data: {
            docId: `ws:${boardRoom.workspaceId}`,
            ...(visitorShareId ? { shareId: visitorShareId } : {}),
            ...(visitorMemberKey ? { shareMember: visitorMemberKey } : {}),
            ...(roomReadOnly ? { readOnly: true } : {}),
            ...(presenceOnly ? { presenceOnly: true } : {}),
            access: socketAccess(boardRoom.workspaceId),
            presenceUser: presenceUser(roomReadOnly),
            ...(socketOwnerProven()
              ? { personProof: 'owner' as const }
              : socketAuthor()
                ? { personProof: 'other' as const }
                : {}),
          },
        });
        if (!upgraded) return new Response('upgrade required', { status: 426 });
        return undefined;
      }

      // --- WebSocket upgrade: a DOC's live editing socket ---
      // `/workspaces/<ws>/docs/<docId>/y`, which was `/y/<docId>`.
      // `?snapshot=1` is that doc's bytes over HTTP, for its page to paint from
      // before the socket (`board-first-reads.ts`). Looked up with the read
      // that binds no file: the socket that follows binds it as ever.
      const snapshot = isSnapshotRead(req, url);
      const live = docSocket(pathname, 'y', snapshot ? (id) => docStore.getForRead(id) : undefined);
      if (live) {
        if ('refusal' in live) return live.refusal;
        // CORS does not apply to websockets — the browser opens the socket and
        // hands the page the data regardless of what headers we set. So the
        // Origin check has to happen HERE, or any page the user visits can
        // sync (and mutate) any doc. Reproduced before this existed: a socket
        // sent with `Origin: https://evil.example.com` synced a real document.
        if (!isAllowedBrowserOrigin(req.headers.get('origin'), policyFor(req))) {
          return j(403, { error: 'origin_not_allowed' });
        }
        const { docId, workspaceId } = live;
        if (snapshot) {
          if (!personsPage) return j(403, { error: 'socket_only' });
          const doc = docStore.getForRead(docId);
          if (!doc) return j(404, { error: 'doc not found' });
          return doc.meta.type === 'markdown' ? snapshotResponse(doc.ydoc) : noSnapshot();
        }
        const type = url.searchParams.get('type') as DocType | null;
        const sourceUrl = url.searchParams.get('sourceUrl') ?? undefined;
        // Mockup docs auto-create on WS — the widget connects first with a
        // known type + sourceUrl (this covers the dev-server surface too;
        // the widget always identifies as 'mockup'). Markdown docs MUST be
        // created upfront via POST /workspaces/<ws>/docs (which auto-attaches
        // a file). The browser navigating to a doc page before the agent has
        // created the doc gets a clean 404 from the shell's own handler.
        //
        // The board the doc lands on is the one the SOCKET's path named. It
        // used to be whichever board `fileUnderBoardWorkspace` picked as a
        // default, because `/y/<docId>` named none — which is the whole
        // reason the widget now carries a `workspace-id`.
        // Decided BEFORE the creation below, not after it. Creating a doc
        // and filing a workspace row is a write like any other, and it used
        // to run above this line: a browser that had proven nobody could
        // open `/y/<any-new-id>?type=mockup` and make the server create a
        // doc and file it under the board workspace, with the read-only carry
        // only stopping the ydoc edits that came afterwards.
        // A socket a mock's host opened for the frame (`mockup-frame.ts`) is
        // read-only as well. The widget never writes to the ydoc — its
        // comments go through the thread routes, which record that they came
        // from inside the mock — and a mock's own script handed a writable
        // socket could plant a thread with no such mark — or, naming an id
        // nobody made, a doc.
        const fromMockFrame = socketViaOf(url) !== undefined;
        const mayCreate = !(requireSignInToWrite && provedNobody()) && !fromMockFrame;
        // A door socket is read-only too, but NOT refused creation: its
        // token proved a person, and the widget's first socket on a new page
        // is how that page's doc comes to exist. What it never gets is a
        // writable doc afterwards — see `widgetDoorGrant` on the admission.
        const readOnly = !mayCreate || widgetDoorGrant !== null;
        if (!docStore.get(docId)) {
          // An archived id is not free. A doc page's comment widget names
          // `type=mockup` too, and when the archive closes its socket it
          // reconnects: creating here filed an empty mock under the archived
          // id, on the board, in place of the doc "Put it back" restores.
          if (type === 'mockup' && !docStore.isArchivedDoc(docId)) {
            // Nothing to read yet, so refusing here gates no read: the doc
            // this socket would have created does not exist for anybody.
            if (!mayCreate) return j(401, signInRequiredBody());
            docStore.getOrCreate(docId, { type, sourceUrl });
            // The widget is the third creation path (next to POST /workspaces/:workspaceId/docs
            // and the MCP tools that front it), so it files its doc too —
            // otherwise a mockup that was only ever opened in a browser is
            // an orphan the board can't see.
            fileUnderBoardWorkspace(docId, workspaceId);
          } else {
            return j(404, { error: 'doc not found' });
          }
        }
        // READ-ONLY, not refused. The editing socket is also the READING
        // socket — a markdown doc's text arrives over it and nowhere else
        // — so refusing the upgrade would gate reading, which this gate
        // must never do. The socket opens, sync step 1 hands over the
        // whole doc, and the core drops anything that would change it
        // (see collab-core-path.ts). Decided once here, at the handshake, and
        // then carried for the life of the connection: the same shape the
        // share authorization uses two lines up.
        // A door widget offers its token as the socket's one subprotocol, and
        // the browser fails a handshake that does not echo it. Bun's upgrade
        // echoes the offered protocol itself — measured: removing an explicit
        // echo here left the 101's header intact (widget-door-http.test.ts).
        // Who is behind a WRITABLE socket, read now because the request is
        // the only place it can be: an edit over the socket arrives long
        // after this handshake was answered (edit-sessions.ts).
        // An agent's socket syncs the whole CRDT, `heldThreads` included, and
        // a commenter's words reach no agent until an editor releases them
        // (`comment-hold.ts`). So it is refused while any are held, and
        // `hangUpHeldAgent` hangs it up the moment one is.
        if (boardAgent && docStore.docThreads.heldCount(docId) > 0) {
          return j(403, {
            error: 'held_comments_pending',
            message: 'comments on this doc wait for an editor; read it with get_doc',
          });
        }
        const editor = readOnly ? null : editorOf(socketAuthor());
        const upgraded = server.upgrade(req, {
          data: {
            docId,
            ...(visitorShareId ? { shareId: visitorShareId } : {}),
            ...(visitorMemberKey ? { shareMember: visitorMemberKey } : {}),
            ...(readOnly ? { readOnly: true } : {}),
            ...(widgetDoorGrant ? { widgetDoorGrant } : {}),
            ...(editor ? { editor } : {}),
            ...(boardAgent ? { agent: true } : {}),
            access: socketAccess(workspaceId),
            presenceUser: presenceUser(readOnly),
          },
        });
        if (!upgraded) return new Response('upgrade required', { status: 426 });
        return undefined;
      }

      // --- SSE (agent-level): every key ONE agent watches, on ONE socket. ---
      //
      // The route that ends the socket-per-watch storm. An MCP child used to
      // open a TCP connection per watched key, so a lead holding 214 watches
      // held 214 sockets; on 2026-09-04 the fleet exhausted this machine's
      // kernel socket memory and the supervisor read the resulting connect
      // failures as an unbound server, restarting it twenty times. The
      // per-key routes below are untouched — a session on the previous
      // bundle keeps using them through the rollout.
      //
      // The channel set is the agent's DURABLE watch set, so this route
      // needs no key list from the caller: the same set a respawn restores
      // from is the one the stream fans out, and `watch_doc` reaches an open
      // stream through the store's change hook rather than a reconnect.
      const agentEventsMatch = pathname.match(/^\/events\/agent\/([^/]+)$/);
      if (agentEventsMatch) {
        // A share visitor never opens one. The same posture the watches REST
        // route takes, and for a stronger reason: this stream carries every
        // channel one agent watches, which is a superset of any one board.
        if (visitor) return j(403, { error: 'not available to share visitors' });
        const streamAgentId = decodeURIComponent(agentEventsMatch[1] ?? '');
        if (!isValidAgentId(streamAgentId)) return j(400, { error: 'bad agentId' });
        if (SHARED_AGENT_IDS.has(streamAgentId)) {
          // Same refusal the watch store makes: a set keyed on the shared
          // identity is every anonymous session's watches at once, so a
          // stream over it would deliver everybody's events into each of
          // them. Those sessions keep the per-key routes.
          return j(400, { error: SHARED_IDENTITY_ERROR, message: SHARED_IDENTITY_MESSAGE });
        }
        // Prove it is that agent. An agent id is a hash of a name written on
        // the board, so before this the id was not a secret and this feed —
        // every channel one agent watches — opened to anyone who could type
        // one. Same function as the watches route runs, so the two doors
        // onto the same feed cannot drift. See auth/agent-token.ts.
        const allowed = authorizeAgentCaller({
          agentId: streamAgentId,
          req,
          address: requestAddress(req),
          key: agentTokenKey(),
          requireToken: requireAgentToken,
        });
        if (!allowed.ok) return j(allowed.status, allowed.body);
        if (allowed.proof === 'legacy') warnLegacyAgentCaller(streamAgentId, '/events/agent/<id>');
        return openAgentMuxStream({
          bus: sse,
          agentId: streamAgentId,
          keys: () => agentWatches.list(streamAgentId, watchKeyExists).watches.map((w) => w.key),
          channelFor: (key) => channelForWatchKey(key, canonicalDocId),
          cursors: parseMuxCursor(sseLastEventId(req, url)),
          onWatchSetChanged: (cb) => agentWatches.onChange(streamAgentId, cb),
          onBoardJoined: (workspaceId) => ctx.parkedComments.offer(workspaceId, streamAgentId),
          ...(offBox(req) ? { transform: offBoxView } : {}),
        });
      }

      // --- SSE (workspace-level): every thread event on any member doc of a
      // workspace/diff review, one stream — agents watch this instead of one
      // stream per file. ---
      //
      // `/workspaces/<id>/events:stream`, not `/events/workspace/<id>`. The
      // old address named the workspace in a segment that was not under
      // `/workspaces`, so the guard could not read it the way it reads every
      // other board path — and it spelled the LIVE stream `events`, which is
      // the activity feed's name on the board's own REST surface. The colon
      // is the design guide's custom-verb spelling, and it is what keeps this
      // apart from the five board panes at `/workspaces/<id>/<tab>`.
      // --- SSE (person-level): the comments addressed to the person this
      // request PROVED (`stall-wiring.ts tellAddressedPeople`). The channel
      // is the proven identity, never a path segment, so there is nothing to
      // name somebody else's with. An agent proof is refused: an agent hears
      // its addressed comments on the board channel. Under the board's
      // address only so a share visitor's admission can judge it; the channel
      // itself spans every board the person is addressed on, each of which
      // they are a member of (`addressees.ts`).
      const meEventsMatch = matchWorkspaceRoute(pathname, 'me/events:stream');
      if (meEventsMatch) {
        if (taskStore.getWorkspace(meEventsMatch.workspaceId) === undefined) {
          return j(404, { error: 'workspace not found' });
        }
        // The person's own proof and nothing else: this channel spans every
        // board, so a widget token (one board, readable by any script on its
        // host page) or an agent's token must never open it. A request that
        // carries one is refused outright, and so is a cookie sent from
        // another origin.
        if (
          boardAgent ||
          widgetTokenProved ||
          widgetDoorGrant !== null ||
          req.headers.has('authorization') ||
          crossOriginCredentials(req.headers, policyFor(req))
        ) {
          return j(403, { error: 'person_proof_required' });
        }
        const me = personProof?.() ?? null;
        if (!me || me.kind !== 'person') {
          return j(401, { error: 'person_proof_required' });
        }
        return openSseStream(
          sse,
          `person~${me.id}`,
          visitorShareId ?? undefined,
          offBox(req) ? offBoxView : undefined,
          undefined,
          sseLastEventId(req, url),
          visitorMemberKey ?? undefined,
        );
      }
      const wsEventsMatch = matchWorkspaceRoute(pathname, 'events:stream');
      if (wsEventsMatch) {
        const workspaceId = wsEventsMatch.workspaceId;
        if (!isValidDocId(workspaceId)) return j(400, { error: 'bad workspaceId' });
        // A workspace channel exists for reviews (diff
        // reviews / folder binds) AND for board workspaces — task.* events
        // broadcast on the same `ws~<id>` channel (§3.6).
        const exists =
          docStore.list().some((m) => m.workspaceId === workspaceId) ||
          taskStore.getWorkspace(workspaceId) !== undefined;
        if (!exists) return j(404, { error: 'workspace not found' });
        // A share visitor's stream carries the §3.3 visitor-contract view
        // of every board event (display names, projected tasks) — the SSE
        // feed is the second door next to the ws doc, and redacting one
        // transport but not the other is how the DocMeta leak shipped. It
        // carries no lead-chat frame at all (`visitorFrame`).
        // An agent's MCP child names itself here; a browser tab does not.
        // A visitor never counts as one — their stream is authorized by a
        // share, and letting a share-bearer claim an agentId would let an
        // outside tab impersonate the agent whose work it can see.
        const streamAgentId = visitor ? undefined : (url.searchParams.get('agentId') ?? undefined);
        // A page never names an agent, so a browser that does is reading
        // frames addressed to that agent alone: its private messages (M10).
        if (streamAgentId !== undefined && isBrowserRequest(req.headers)) {
          return j(403, { error: 'agent-stream-browser' });
        }
        return openSseStream(
          sse,
          `ws~${workspaceId}`,
          visitorShareId ?? undefined,
          visitor ? visitorFrame(visitor.workspaceId) : offBox(req) ? offBoxView : undefined,
          streamAgentId,
          sseLastEventId(req, url),
          visitorMemberKey ?? undefined,
        );
      }
      // --- SSE (doc-level) ---
      // `/workspaces/<ws>/docs/<docId>/events:stream`, which was
      // `/events/<docId>`. The colon verb is the same spelling the board's
      // own stream uses one block up, and for the same reason: it keeps the
      // LIVE stream apart from `events`, which is the activity feed's name on
      // the REST surface.
      const docEvents = docSocket(pathname, 'events:stream');
      if (docEvents) {
        if ('refusal' in docEvents) return docEvents.refusal;
        const eventsDoc = docStore.get(docEvents.docId);
        if (!eventsDoc) return j(404, { error: 'doc not found' });
        // The CHANNEL is the doc's own id: a watcher that opened the stream
        // by the readable name and a writer that fired on the canonical one
        // have to meet, and they only do if both spellings collapse here.
        return openSseStream(
          sse,
          eventsDoc.docId,
          visitorShareId ?? undefined,
          // The same view the board stream takes above.
          visitor ? visitorFrame(visitor.workspaceId) : offBox(req) ? offBoxView : undefined,
          undefined,
          sseLastEventId(req, url),
          visitorMemberKey ?? undefined,
        );
      }
      return null;
    })();
    if (answered === null) return null;
    if (answered instanceof Promise) {
      return { kind: 'dialing', outcome: answered.then(settledStream) };
    }
    return settledStream(answered);
  };

  return { serveUpgradeAndStreamRoutes };
}
