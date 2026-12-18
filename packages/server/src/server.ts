import { join } from 'node:path';
import {
  type Thread,
  type User,
  type WebhookPayload,
  agentIdForName,
  attachmentIdOf,
  emailIdentityId,
  isEmailLike,
  parseThreadReviewItemId,
} from '@claude-workspaces/core';
import { REVIEW_QUEUE_RANKED_EVENT } from '@claude-workspaces/core/review-blocks';
import { COLLAB_CORE_CHANGED } from '@claude-workspaces/core/workspace-presence';
import { createAccessDeps } from './access-deps.ts';
import { releaseActivityLock } from './activity-lock.ts';
import {
  commentTrustOf,
  isOwnerActor,
  ownerDisplayNames,
  ownerIdentityIds,
} from './actor-identity.ts';
import { mentionTargets } from './addressees.ts';
import { createAgentAccess } from './agent-access-wiring.ts';
import { firstNameOf } from './agent-connect/connect-service.ts';
import { AgentNoteLog } from './agent-note-log.ts';
import { AgentNoteRing } from './agent-notes.ts';
import { AgentWatches } from './agent-watches.ts';
import { AllowRuleProposals } from './allow-rules.ts';
import { AppOutages } from './app-outage.ts';
import { appStateFrameGrant, appStateViewer } from './app-state/gate.ts';
import { AppStateRelay } from './app-state/relay.ts';
import { appStateSocketPath } from './app-state/seed.ts';
import {
  type AppStateRole,
  appStateTokenKey,
  checkAppStateToken,
  mintAppStateToken,
} from './app-state/token.ts';
import { appVoiceLimitsFromEnv } from './app-voice/limits.ts';
import { AppVoiceRelay } from './app-voice/relay.ts';
import { appSayer } from './app-voice/say.ts';
import { appVoiceSocketPath } from './app-voice/seed.ts';
import { appVoiceTokenKey, checkAppVoiceToken, mintAppVoiceToken } from './app-voice/token.ts';
import { localOnlyPlacesFrom, offBoxAddressedView, offBoxAskView } from './ask-feed.ts';
import { AttachmentPrivacyStore, isOnBox } from './attachment-privacy.ts';
import { identifyCallerAgent } from './auth/agent-caller.ts';
import {
  authorizeAgentCaller,
  createLegacyAgentWarner,
  createRefusedMintWarner,
  agentTokenKey as deriveAgentTokenKey,
  mintAgentToken,
  refuseNonLocalAgentCaller,
  verifiedLocalAgent,
  verifyAgentToken,
} from './auth/agent-token.ts';
import { githubPushKeyKey } from './auth/github-push-key.ts';
import { lastBoardActivityAt } from './board-activity.ts';
import { linkCandidateOf } from './board-links.ts';
import { DEFAULT_BOARD_WORKSPACE_NAME, createBoardMembership } from './board-membership.ts';
import { createBoardProject } from './board-project.ts';
import { BoardSocketRoots, boardSocketRootsPath } from './board-socket-roots.ts';
import { openBoardSockets } from './board-sockets.ts';
import { createBoardSummaries } from './board-summary.ts';
import { BOARD_TIMINGS } from './board-timings.ts';
import {
  backfillAttachmentsAtBoot,
  startParkMigration,
  syncOwnerItemsAtBoot,
} from './boot-passes.ts';
import { type BrowserSentryConfig } from './browser-sentry.ts';
import { ChatAudit } from './chat-audit.ts';
import { planBoardReading } from './coach/week-plan.ts';
import { wireCoach } from './coach/wiring.ts';
import { CollabCorePath } from './collab-core-path.ts';
import {
  CollabCoreSwitch,
  collabCoreView,
  parseCollabCoreDefault,
  parseCollabCoreEnv,
} from './collab-core-switch.ts';
import { CollabRooms } from './collab-rooms.ts';
import { type CommentHoldFor, createCommentHold, createHeldAnnouncer } from './comment-hold.ts';
import { type CommentTrustFor, createCommentTrust } from './comment-trust.ts';
import { boardTokenLease } from './connector/board-token-lease.ts';
import { createConnectorHost } from './connector/host.ts';
import { hostedSessionFactory } from './connector/session-factory.ts';
import { loadConnectorSnapshot, saveConnectorSnapshot } from './connector/snapshot.ts';
import { createCrossReview } from './cross-review.ts';
import { FileDirectMessageStore } from './direct-messages.ts';
import { wireDispatches } from './dispatch-wiring.ts';
import { DiskHistoryStore } from './doc-history/log.ts';
import { DocHistory } from './doc-history/recorder.ts';
import { mountedFolderHolding } from './doc-image-store.ts';
import { DocStore, type LiveDoc } from './doc-store.ts';
import { createEffortScoring } from './effort-scoring.ts';
import { InflightRegistry, LoopLagMonitor } from './event-loop.ts';
import { originOfHeaders, withEventOrigin } from './event-origin.ts';
import { createFolderWatches, liveSourceOf, timerWatch, watchCanWedge } from './folder-watch.ts';
import { createFrameHost } from './frame-host.ts';
import { frameKeys } from './frame-ticket.ts';
import { personProofOf, refuseStaleSignIn } from './fresh-signin.ts';
import { ProxyLink } from './git-push/proxy-link.ts';
import { GithubHub, githubHubPath } from './github-hub.ts';
import { moveTasksForMergedPr } from './github-merge-tasks.ts';
import { HomeFeedFollowers } from './home-feed-followers.ts';
import { homeFeedOf } from './home-feed.ts';
import { createHomeLeadWatch } from './home-lead-watch.ts';
import { createHomePane } from './home-pane.ts';
import { HOME_REMOTE_TOKENS_FILE } from './home-remote-tokens.ts';
import { createHomeRemotes } from './home-remotes.ts';
import type { HonoBoardAppEnv, HonoOpenAppEnv } from './hono-env.ts';
import { createIdentitySetup } from './identity-setup.ts';
import { LANDING_CHANGED_EVENT, LANDING_CHANNEL, createLandingChanges } from './landing-changes.ts';
import {
  inProjectOrder,
  mergeRemotePlaced,
  placedRemoteKeys,
  remotePlacedItems,
  remotePlanBoards,
  renderRemoteReview,
  withRemoteBoards,
} from './landing-remote.ts';
import { LeadLineHolds, leadHoldArm } from './lead-chat/lead-line-holds.ts';
import { meetingLeadFeedEnabled } from './lead-chat/meeting-feed.ts';
import { wireLeadRanks } from './lead-rank-wiring.ts';
import { leadStatusOf } from './lead-status.ts';
import { createMarkdownLister } from './library.ts';
import { describeLiveness } from './liveness.ts';
import { type LookupDoc, boardLookupDocs } from './meeting-lookup.ts';
import { retitleClockTitlesAtBoot } from './meeting-titler.ts';
import { wireMeetings } from './meeting-wiring.ts';
import { confinedAgentDoor } from './middleware/confined-agent-door.ts';
import { loopbackUidDoor } from './middleware/loopback-uid-door.ts';
import { isBrowserRequest } from './middleware/write-gate.ts';
import { boardLinkedItems } from './mockup-linked-items.ts';
import { MountStore } from './mount-store.ts';
import { parseMuxCursor } from './mux-cursor.ts';
import { rollupNotesQuality } from './notes-quality-store.ts';
import { NOTES_QUALITY_WINDOW_MS } from './notes-quality-thresholds.ts';
import { PageLoadLog } from './page-loads.ts';
import {
  ACCESS_CHANNEL,
  PROMPTS_CHANNEL,
  VOICE_CHANNEL,
  createPageNudger,
  wirePageNudges,
} from './page-nudges.ts';
import { createParkedComments } from './parked-comments.ts';
import { PermissionGrants, wirePermissionGrantRelease } from './permission-grants.ts';
import { readReleasedPluginVersion } from './plugin-release.ts';
import { FilePrivateMessageStore } from './private-messages.ts';
import { createPromptStore } from './prompt-store.ts';
import { tailnetHostname } from './public-host.ts';
import { createPushAnnounce } from './push-announce.ts';
import {
  type RequestAdmission,
  createOriginPolicy,
  createRequestAdmission,
} from './request-admission.ts';
import { createRequestAttribution } from './request-attribution.ts';
import { BLOCKING_WAIT_WINDOW_MS, blockingWait } from './review-answer-ledger.ts';
import { createReviewGate } from './review-gate.ts';
import { ReviewSizePrefs } from './review-size-prefs.ts';
import { createStaleAskNotifier } from './review-stale-notify.ts';
import { wireRosters } from './roster-wiring.ts';
import { roleMeets } from './route-role-rules.ts';
import { ROUTE_TABLE } from './route-table-rows.ts';
import { routesForServer } from './route-table.ts';
import { type AccessRoutesContext } from './routes/access.ts';
import { type AgentIdentityRoutesContext } from './routes/agent-identity.ts';
import { type AppRoutesContext } from './routes/apps.ts';
import { type ArchiveRoutesContext, createArchiveRoutes } from './routes/archive.ts';
import { type AuthShareRoutesContext } from './routes/auth-share.ts';
import type { BoardAgentNotesRoutesContext } from './routes/board-agent-notes.ts';
import { boardImportRoutesContext } from './routes/board-import.ts';
import { type BoardSocketRootsRoutesContext } from './routes/board-socket-roots.ts';
import { type BoardTokenRoutesContext } from './routes/board-tokens.ts';
import { type ChatAuditRoutesContext } from './routes/chat-audit-routes.ts';
import { type CoachRoutesContext } from './routes/coach.ts';
import { type DocMoveRoutesContext } from './routes/doc-move.ts';
import type { DocRoutesContext } from './routes/docs-routes-context.ts';
import { startServerFeatures } from './routes/features.ts';
import { type GitProxyLinkRoutesContext } from './routes/git-proxy-link.ts';
import { type GithubHubRoutesContext } from './routes/github-hub.ts';
import { recordHomeAnswer } from './routes/home-answer-record.ts';
import { homeAnswerContext } from './routes/home-answer.ts';
import { type HomeFeedRoutesContext } from './routes/home-feed.ts';
import { createHonoApp } from './routes/hono-app.ts';
import { honoBoardFamilies } from './routes/hono-board-families.ts';
import { honoFamilies } from './routes/hono-families.ts';
import { createHonoFront } from './routes/hono-front.ts';
import { honoOpenFamilies } from './routes/hono-open-families.ts';
import { honoTailFamilies } from './routes/hono-tail-families.ts';
import { type LoadReportRoutesContext } from './routes/load-reports.ts';
import { type MeetingCalendarRoutesContext } from './routes/meetings-calendar.ts';
import { type MountRoutesContext } from './routes/mounts.ts';
import { type OpsRoutesContext } from './routes/ops.ts';
import type { PrivateMessageRoutesContext } from './routes/private-messages.ts';
import { type PromptRoutesContext } from './routes/prompts.ts';
import { type RecallWebhookRoutesContext } from './routes/recall-webhook.ts';
import { type RepoRoutesContext } from './routes/repos.ts';
import { type ReviewFileRoutesContext } from './routes/review-files.ts';
import { type ReviewQueueRoutesContext } from './routes/review-queue.ts';
import { applyMasterFlip } from './routes/share-switch.ts';
import { createShellStatic } from './routes/shell-static.ts';
import { type TaskRoutesContext } from './routes/tasks.ts';
import { createUpgradeStream } from './routes/upgrade-stream.ts';
import { type VoiceAgentLlmRoutesContext } from './routes/voice-agent-llm.ts';
import { type VoiceApiRoutesContext } from './routes/voice-api.ts';
import { type VoicePageRoutesContext } from './routes/voice-page.ts';
import { type LibraryRoutesContext, libraryRunOutputSource } from './routes/workspace-library.ts';
import { type WorkspaceRoutesContext } from './routes/workspaces.ts';
import { captureServerError, captureServerWarning } from './sentry.ts';
import type { ServerHandle } from './server-handle.ts';
import type { ServerOptions } from './server-options.ts';
import { createServerUrls } from './server-urls.ts';
import { startShareSweep } from './share-sweep.ts';
import { buildAccessView } from './share/access-view.ts';
import { createAccessProposals, wireSharingNotice } from './sharing-notice-wiring.ts';
import { rankFallbackBoards } from './sharing-notice.ts';
import { sharingOffCardPath, sharingOffDoorAllows } from './sharing-off-door.ts';
import { boundFiles } from './slow-fs.ts';
import { SlowLoadAlarm } from './slow-load-alarm.ts';
import { type UpgradeData, createSocketHandlers } from './socket-handlers.ts';
import { SpendAlarm, setSpendAlarm } from './spend-alarm.ts';
import { interviewDocs } from './spoken-reply/interview-docs.ts';
import { PlanMinutes } from './spoken-reply/plan-minutes.ts';
import { thoughtJudge } from './spoken-reply/thought-finished.ts';
import { claimReplayMarks, saveReplayMarks } from './sse-marks.ts';
import { channelForWatchKey, openAgentMuxStream } from './sse-mux.ts';
import { HTTP_IDLE_TIMEOUT_SEC, SseBus, openSseStream } from './sse.ts';
import { createStallWiring } from './stall-wiring.ts';
import { cryptoId } from './task-fields.ts';
import { isReservedGoalId } from './task-goals.ts';
import { TaskProjection, workspaceDocId } from './task-projection.ts';
import { type RunOutputSource, itemsLinking, noteOutputOpened } from './task-run-output.ts';
import { DEFAULT_SPAWNER_AGENT_ID } from './task-scheduled-wake.ts';
import { SCHEDULER_ACTOR } from './task-scheduler.ts';
import {
  applySeedBoardAtBoot,
  createRewriteTaskBody,
  wireArtifactChecker,
  wireTaskClocks,
  wireTaskEventStreams,
  wireTaskStoreReaders,
} from './task-store-wiring.ts';
import { type Task, TaskStore } from './tasks.ts';
import { ThreadOpenerProofs, threadOpenerProofsPath } from './thread-opener-proofs.ts';
import { ThreadRequestDedup } from './thread-request-dedup.ts';
import { UptimeMonitor } from './uptime.ts';
import { voiceAgentList } from './voice-agent-list.ts';
import { workspacesVoiceAgents } from './voice-api/backend.ts';
import { VoiceChat } from './voice-api/chat.ts';
import { VoiceApiTokens, voiceApiTokenKey, voiceTokensPath } from './voice-api/tokens.ts';
import { wireVoice } from './voice-wiring.ts';
import { type WebhookLogEntry, createWebhookDispatcher } from './webhooks.ts';
import { isRetired } from './workspace-store.ts';
import { createWorkspacesOfMember } from './workspaces-of-member.ts';
import { restampPerson } from './yjs-protocol.ts';

const DEFAULT_PORT = Number(process.env.PORT ?? 8787);

/** Attribution for a write that arrived with no author at all. Deliberately
 *  NOT Bryan: an unattributed action must never gain his authority just
 *  because a field was missing. */

const ANONYMOUS_ACTOR: User = {
  id: 'anon-unattributed',
  name: 'Anonymous',
  kind: 'anon',
  color: '#8a8a8a',
};

import { createAgentSpots } from './agent-spots.ts';
import { BOARD_FEEDBACK_DOC_ID } from './doc-ids.ts';
import { createFeedbackOwner } from './feedback-owner.ts';
import { createPersonPresence, describeLanding } from './person-presence.ts';
import {
  HTML_SHELL_HEADERS,
  appCacheControl,
  boardLastActivity,
  readAppAssetManifest,
  renderAccessShell,
  renderBoardShell,
  renderReviewsShell,
  renderSigninShell,
  renderVoiceShell,
  serveStaticUnder,
} from './shells.ts';
import { taskIdOfBodyDoc } from './task-row.ts';

/**
 * Re-exported: these were declared in this file until the HTML shells moved
 * to `shells.ts`, and the tests and `bin.ts` address them here. The
 * definitions live there now; this keeps the public surface where callers
 * already point.
 */
export {
  HTML_SHELL_HEADERS,
  BOARD_FEEDBACK_DOC_ID,
  appCacheControl,
  readAppAssetManifest,
  renderBoardShell,
  renderSigninShell,
  serveStaticUnder,
};

export type { ServerHandle, ServerOptions };

/**
 * `revisedRange` off a request body: the offsets into the NEW detail that a
 * caller says changed.
 *
 * One parser for both revise routes — the ticket one and the doc-thread one.
 * It was inline in the ticket route when it was the only one; copying it
 * would have been two places free to disagree about what a legal span is,
 * which is the drift this file has been bitten by before. An absent range is
 * legal and means "derive it".
 */
function parseRevisedRange(
  raw: unknown,
): { ok: true; range?: { start: number; end: number } } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true };
  const r = raw as { start?: unknown; end?: unknown } | null;
  const start = r?.start;
  const end = r?.end;
  if (
    typeof start !== 'number' ||
    typeof end !== 'number' ||
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    end < start
  ) {
    return { ok: false, error: 'revisedRange must be {start, end} offsets with start <= end' };
  }
  return { ok: true, range: { start, end } };
}

export function createServer(opts: ServerOptions = {}): ServerHandle {
  const port = opts.port ?? DEFAULT_PORT;
  // `CW_TEST_BIND_HOST` is set by `test/loopback-bind.preload.ts` for every
  // `bun test` run and by nothing else; see `ServerOptions.hostname`.
  const hostname = opts.hostname ?? process.env.CW_TEST_BIND_HOST;
  const dataDir = opts.dataDir ?? join(process.cwd(), 'data');
  // The words every prompt on this server runs on. `bin.ts` hands its own
  // store down so one instance serves the routes, the notes composer and the
  // classifiers; a server spun up without one builds its own, because reading
  // a file beside the data dir is not the kind of dependency the seam rule is
  // about (see ServerOptions.promptStore).
  const promptStore = opts.promptStore ?? createPromptStore({ dataDir });
  const slowRequestMs = opts.slowRequestMs ?? 500;
  const clientReleaseRootDir = opts.clientReleaseRootDir ?? null;
  const widgetDist = opts.widgetDistDir ?? null;
  const markdownAppDist = opts.markdownAppDistDir ?? null;
  /**
   * Browser Sentry config for every shell this server renders or rewrites.
   * `null` — not an empty DSN — when unconfigured, which is what makes the
   * "no DSN, no tags, no script, no SDK, no outbound request" chain start
   * from one check rather than five. See browser-sentry.ts.
   */
  const browserSentry: BrowserSentryConfig | null = opts.sentryDsn
    ? {
        dsn: opts.sentryDsn,
        release: opts.sentryRelease ?? null,
        environment: opts.sentryEnvironment ?? null,
      }
    : null;
  const demosDir = opts.demosDir ?? null;

  // Who may reach this server, over which hostname: the sharing registry,
  // the share-link store, the master switch and the three Access verifiers,
  // built from the settings `server-config.ts` resolved. See server-deps.ts —
  // `createServer` composes them, it does not derive them.
  const {
    shares,
    shareLinks,
    shareLinkHosts,
    shareLinkBaseHost,
    shareLinkVerifier,
    sharingGate,
    cookieKey,
    boardShareTarget,
    cfAccessVerifier,
    staticAccessVerifier,
    accessTunnelHosts,
    collabAccessVerifier,
    proxiedTrustedEmails,
    proxiedTrustedVerifier,
    proxiedTrustedHosts,
    recallCallbackHost,
    boardSignIn,
    signInDoor,
    signInAgainPath,
    ownerSignIn,
  } = createAccessDeps({
    dataDir,
    opts,
    // Forward reference on purpose: the task store is built below, and
    // `boardShareTarget` is only ever asked at request time.
    isBoard: (workspaceId) => taskStore.getWorkspace(workspaceId) !== undefined,
    // Forward references too, asked only when Better Auth is about to write a
    // user row (`auth/board-signin.ts`).
    mayHaveAccount: (email, verified) =>
      verified &&
      (proxiedTrustedEmails.has(email) ||
        taskStore
          .listWorkspaces()
          .some((b) => collabMemberOf(b.id, email) || shareLinkMemberOf(b.id, email))),
  });
  /** Anyone besides the owner can reach the board: a share link, a member
   *  who redeemed one, or a share. Read by the sharing notice. */
  const boardIsShared = (workspaceId: string): boolean =>
    (shareLinks?.forWorkspace(workspaceId).length ?? 0) > 0 ||
    (shareLinks?.membersOf(workspaceId).length ?? 0) > 0 ||
    (shares?.list() ?? []).some((sh) => sh.workspaceId === workspaceId);

  const sse = new SseBus();
  opts.observeBus?.(sse);
  // Pick up where the last clean shutdown left off, so a deploy is silent on
  // every channel nothing happened on. Discarded automatically if that process
  // died instead of stopping — see sse-marks.ts for why that direction is the
  // safe one.
  sse.restoreMarks(claimReplayMarks(dataDir));
  // Open `/` and `/review` pages hear one frame per burst, naming the parts
  // of `/` that changed.
  const landingChanges = createLandingChanges({
    emit: (parts) => {
      const frame = { event: LANDING_CHANGED_EVENT, parts };
      sse.broadcastTransient(LANDING_CHANNEL, frame);
    },
    coalesceMs: BOARD_TIMINGS.landingMs,
  });
  sse.tap(landingChanges.observe);
  // Home across servers: pulled from each other server, never pushed here
  // (home-remotes.ts). Started once the port is bound, below.
  const homeRemotes = opts.homeRemotes
    ? createHomeRemotes({
        config: opts.homeRemotes.config,
        ...(opts.homeRemotes.fetch ? { fetch: opts.homeRemotes.fetch } : {}),
        ...(opts.homeRemotes.retryMs !== undefined ? { retryMs: opts.homeRemotes.retryMs } : {}),
        stateFile: join(dataDir, HOME_REMOTE_TOKENS_FILE),
        onChange: () => landingChanges.notify('boards'),
      })
    : null;
  const webhookLog: WebhookLogEntry[] = [];
  const webhooks = createWebhookDispatcher({
    ...(opts.webhookFetch ? { fetchImpl: opts.webhookFetch } : {}),
    onLog: (e) => {
      webhookLog.push(e);
      if (webhookLog.length > 1000) webhookLog.shift();
    },
  });
  // Every human-facing URL — see server-urls.ts. Built before the doc store,
  // which decorates every doc's metadata with `withReviewUrl`; the stores and
  // the bound port are read only when a URL is asked for, during requests and
  // thread events.
  const { externalBaseUrl, threadUrl, withReviewUrl } = createServerUrls({
    opts,
    boundPort: () => server.port ?? port,
    taskStore: () => taskStore,
    docStore: () => docStore,
    resolveWorkspaceForDoc: (docId) => resolveWorkspaceForDoc(docId),
  });
  // Generation is opt-IN at this seam: no summarizer, no outbound call, ever.
  // See ServerOptions.summarizer for why constructing one here was wrong.
  const summarizer = opts.summarizer ?? null;
  const pluginRefresher = opts.pluginRefresher ?? null;
  const deployer = opts.deployer ?? null;
  /**
   * When `Bun.serve` returned — the moment this process actually started
   * listening. Null until then, which is what makes `liveness.ok` a claim
   * about the port rather than about the code that would like to bind it.
   */
  let boundAt: number | null = null;
  /**
   * The machine-wide discovery slot, or nothing. Defaulted to "no entry"
   * rather than to a real read: a server built without the seam (every test,
   * every embedded server) has no business resolving the developer's own
   * `~/.claude`, and `bin.ts` is the one place that passes the real reader.
   */
  const readDiscoveryEntry =
    opts.discoveryEntry ?? ((): { port: number; pid: number } | null => null);
  // The meetings: the store, voice feedback, the planning ears, the
  // microphone and bot relays, and calendar join — see meeting-wiring.ts.
  // HERE, before the doc store, because the doc store asks the meeting store
  // whether a doc is recording; everything built later is read through
  // `late`, only once a meeting is live.
  const meetings = wireMeetings({
    dataDir,
    opts,
    sse,
    notifyLanding: (part) => landingChanges.notify(part),
    recallCallbackHost,
    proxiedTrustedHosts,
    anonymousColor: ANONYMOUS_ACTOR.color,
    late: {
      docStore: () => docStore,
      taskStore: () => taskStore,
      taskProjection: () => taskProjection,
      mountStore: () => mountStore,
      readyNudger: () => readyNudger,
      spokenBoard: () => spokenBoard,
      planMinutes: () => planMinutes,
      fileUnderBoardWorkspace: (docId, requested) => fileUnderBoardWorkspace(docId, requested),
      backTargetFor: (docId) => backTargetFor(docId),
      fileReviewRequest: (docId, author, text) => fileReviewRequest(docId, author, text),
      lookupDocs: (workspaceId, exceptDocId) => lookupDocs(workspaceId, exceptDocId),
      meetingCoverage: () => (docId, coverage) => leadChatMeetings.coverageForDoc(docId, coverage),
    },
  });
  const {
    meetingStore,
    voiceRelay,
    meetingEars,
    meetingRelay,
    leadAnswers,
    recallRelay,
    calendarStore,
    calendarSync,
    attendees,
    calendarOauthStates,
  } = meetings;
  // Late-bound because DocStore is constructed before the task store and the
  // projection it needs. Nothing can fire through it until a doc exists,
  // which is after both.
  let onLiveDocEvent: ((docId: string, payload: WebhookPayload) => void) | null = null;
  // Late-bound for the same reason: it reads the roster and the board
  // membership, both built further down. Until then only the owner is trusted.
  let commentTrustFor: CommentTrustFor | null = null;
  let commentHoldFor: CommentHoldFor | null = null;
  let announceHeld: ((docId: string) => void) | null = null;
  let trustBoardsFor: ((docId: string) => Set<string>) | null = null;
  // Late-bound too: the projection arms a task body, and brings a board doc
  // up to date, as it loads (`TaskProjection.docLoaded`), so it need not load
  // either one ahead of a reader.
  let projectLoadedDoc: ((doc: LiveDoc) => void) | null = null;
  // Built before the store so it attaches to every doc the store wires. Which
  // docs it records is late-bound: the core switch and the board membership
  // are built further down. Until then it records nothing.
  let historyScope: ((doc: LiveDoc) => boolean) | null = null;
  const docHistory = new DocHistory({
    store: new DiskHistoryStore(dataDir),
    inScope: (doc) => historyScope?.(doc) ?? false,
    // A board doc's rows are the task store's projection, which reverts any
    // other write to them (`task-projection.ts`), so a restore leaves them.
    ownedElsewhere: (doc) => (doc.docId.startsWith('ws:') ? ['tasks', 'workspace'] : []),
  });
  const docStore: DocStore = new DocStore({
    dataDir,
    onDocWired: (doc) => {
      docHistory.attach(doc);
      projectLoadedDoc?.(doc);
    },
    onDocPurged: (docId) => docHistory.forget(docId),
    sse,
    webhooks,
    // These go out in live frames, which a share visitor may hear.
    decorateDocMeta: (meta) => {
      const { mockBoard: _board, ...shown } = withReviewUrl(meta);
      return shown;
    },
    onDocEvent: (docId, payload) => onLiveDocEvent?.(docId, payload),
    // A task's comments name the task. Read at fire time, after taskStore exists.
    docTitle: (docId) => {
      const taskId = taskIdOfBodyDoc(docId);
      return taskId ? taskStore.getTask(taskId)?.title : undefined;
    },
    // A doc being recorded into stays resident: the notes reach it by a door
    // no other eviction hold can see. See `DocStoreConfig.isRecording`.
    isRecording: (docId) => meetingStore.active(docId) !== undefined,
    commentTrust: (docId, author) => commentTrustFor?.(docId, author) ?? commentTrustOf(author),
    commentTrustBoards: (docId) => [...(trustBoardsFor?.(docId) ?? [])],
    holdsComment: (docId, author) => commentHoldFor?.(docId, author) ?? false,
    onCommentHeld: (docId) => announceHeld?.(docId),
    ...(opts.editSessionIdleMs !== undefined ? { editSessionIdleMs: opts.editSessionIdleMs } : {}),
    ...(summarizer ? { summarizer } : {}),
    ...(opts.componentFetch ? { componentFetch: opts.componentFetch } : {}),
  });
  // A planning meeting's minutes, under the plan section each is about.
  const boardDocIds = (ws: string) => taskStore.getWorkspace(ws)?.docIds;
  const planMinutes = new PlanMinutes(
    interviewDocs(docStore, boardDocIds),
    (docId) => docStore.peekMeta(docId)?.huddleKind === 'plan',
  );
  // Materialize the shared board-feedback doc at startup rather than letting
  // the first widget connection conjure it. A doc created by a `/y/<id>`
  // connect has no title and no type, so it reads as a ghost in list_docs —
  // and this one is meant to be found and watched by an agent that never
  // visited a board.
  docStore.getOrCreate(BOARD_FEEDBACK_DOC_ID, {
    type: 'mockup',
    title: 'Board feedback (all workspaces)',
  });
  // Server-side half of the double-submit fix: the doc composer's in-flight
  // guard stops ONE call site from ever sending the repeat, this catches
  // whatever gets through anyway (a request that landed but read as a
  // client-side failure, a future caller that reintroduces the race).
  const threadRequestDedup = new ThreadRequestDedup<Thread | null>();
  // The board task store (plan §3.2/§3.3): server-owned workspaces + tasks,
  // persisted as per-workspace sidecars under <dataDir>/workspaces/.
  const taskStore = new TaskStore({
    dataDir,
    debounceMs: BOARD_TIMINGS.taskSaveMs,
    ...(opts.heartbeatFreshMs !== undefined ? { heartbeatFreshMs: opts.heartbeatFreshMs } : {}),
    ...(opts.observedWorkFreshMs !== undefined
      ? { observedWorkFreshMs: opts.observedWorkFreshMs }
      : {}),
  });
  taskStore.onWorkspaceCreated = () => landingChanges.notify('boards');
  // Which docs each agent identity is watching — the durable memory behind
  // the MCP child's session-scoped SSE subscriptions, so a respawned session
  // can re-wire them instead of silently starting from `[]`. See
  // agent-watches.ts.
  const agentWatches = new AgentWatches({ dataDir });

  /**
   * A watch key is live when the thing it names still exists: a live doc, or
   * for `ws:<id>` a board workspace / review. Anything else is a subscription
   * the child would open against a 404 forever.
   *
   * Closure-level rather than route-local because two routes need the same
   * answer — the watches list, and the attach response that reports how many
   * watches this session actually has. Two copies would be two definitions of
   * "live" free to drift, on a pair of readings that only mean anything when
   * they agree.
   */
  const watchKeyExists = (key: string): boolean => {
    if (docStore.docExists(key)) return true;
    if (!key.startsWith('ws:')) return false;
    const wsId = key.slice('ws:'.length);
    return (
      taskStore.getWorkspace(wsId) !== undefined ||
      docStore.list().some((m) => m.workspaceId === wsId)
    );
  };
  if (agentWatches.loadError) {
    console.error(`[agent-watches] ${agentWatches.loadError}`);
  }

  // The per-agent memory of turn / denial notes (agent-notes.ts). In-process
  // only: the durable copy is the note pinned to the row it landed on — or,
  // when no row would take it, the line appended to the board's own
  // unplaced-note log below.
  const agentNotes = new AgentNoteRing();
  // Notes no row would take (agent-note-log.ts). A board where one session
  // holds several in-progress rows can place none of its end-of-turn
  // messages, and before this they existed only in the ring above: 20 per
  // agent, read by nothing, gone on restart.
  const agentNoteLog = new AgentNoteLog(dataDir);
  // The repeated-denial watcher (allow-rules.ts): a third denial of one
  // shape in a week files a paste-ready allow rule as a review item. It
  // reads the task notes the routes below append and writes nothing but its
  // own sidecar — never a settings file.
  const allowRules = new AllowRuleProposals(dataDir);
  // The grant card's writer (permission-grants.ts): the ONE path on this
  // server that edits a settings file, built only when bin.ts named one.
  // Its lines come back out when their task closes, and at boot for any
  // close this process missed.
  const permissionGrants = opts.permissionSettingsPath
    ? new PermissionGrants(dataDir, opts.permissionSettingsPath)
    : undefined;
  if (permissionGrants) {
    wirePermissionGrantRelease(taskStore, permissionGrants, (taskId, message) =>
      console.warn(`[feedback] permission grant for ${taskId} not released: ${message}`),
    );
  }
  /**
   * The board's docs as a lookup ask sees them — the three narrow questions
   * `boardLookupDocs` asks, answered from this server's own stores. The
   * rules about what qualifies live there, where they are tested.
   */
  function lookupDocs(workspaceId: string, exceptDocId: string): LookupDoc[] {
    return boardLookupDocs(
      {
        docIds: (id) => taskStore.getWorkspace(id)?.docIds,
        docTitle: (docId) => docStore.peekMeta(docId)?.title,
        // Oldest first, so the newest meeting is the tail.
        lastMeetingAt: (docId) => meetingStore.list(docId).at(-1)?.startedAt,
      },
      workspaceId,
      exceptDocId,
    );
  }

  /** A denial's own agent, as the author of the item it triggered — so the
   *  card says who was blocked, the way a comment-borne ask names its poster. */
  function proposeAllowRule(
    task: Task,
    note: { kind: string; text: string; agent: string; at: number },
  ): void {
    if (note.kind !== 'denial') return;
    let filed: ReturnType<AllowRuleProposals['onDenial']>;
    try {
      filed = allowRules.onDenial(
        taskStore,
        { agent: note.agent, text: note.text, ts: note.at },
        task,
      );
    } catch {
      // The hook's path: a note that landed must not turn into a 500 because
      // the proposal behind it could not be written.
      return;
    }
    if (!filed) return;
    // Same two steps the review-item route takes: re-project so the board
    // doc carries the item, and announce so the queue hears about it.
    taskProjection.refreshTask(filed.task);
    announceTaskReview(filed.task, filed.item, {
      id: agentIdForName(note.agent),
      name: note.agent,
      kind: 'known',
      color: ANONYMOUS_ACTOR.color,
    });
  }
  // Builder dispatches, their closing reports and the parallelism cap every
  // reader sees — see dispatch-wiring.ts.
  const { dispatches, dispatchReports, parallelismCapView, capSummary, holdersClause } =
    wireDispatches({ dataDir, taskStore, opts });

  // The per-agent unfiled-ask counters the daily chat audit publishes, kept
  // so a session can read its own number back. The audit is the only writer
  // — the server cannot see chat — see chat-audit.ts for the honest limits.
  const chatAudit = new ChatAudit({ dataDir });
  if (chatAudit.loadError) {
    console.error(`[chat-audit] ${chatAudit.loadError}`);
  }

  // The push announcement and the review-item quality gate are built LATER,
  // once `resolveWorkspaceForDoc` and the task projection exist — see
  // `createPushAnnounce` / `createReviewGate` further down. Their functions
  // are only ever called from a route or a hook, so the callers above that
  // name one (`proposeAllowRule`, `stallVerdict`) reach it at request time.

  // Effort scoring — see effort-scoring.ts. Built ABOVE the subscription
  // that calls it, so `scoreEffortEstimate` is declared before its first
  // use: on main it was a hoisted function declaration and the order could
  // not bite, and a `const` in the temporal dead zone would throw if a task
  // event ever fired during init. The projection it re-projects through is
  // built further down, so it arrives as a thunk.
  const { scoreEffortEstimate, rescoreStaleEffortEstimates, stopEffortRescore } =
    createEffortScoring({
      taskStore,
      refreshTask: (task) => taskProjection.refreshTask(task),
      opts,
    });
  // The store's events onto the board channel (except the ones no agent acts
  // on), effort re-scoring on a change of words, and the two delivery probes
  // — see task-store-wiring.ts.
  wireTaskEventStreams({ taskStore, sse, scoreEffortEstimate });
  // The ydoc projection (§3.3): ws:<workspaceId> board docs the server
  // writes and defends (foreign writes reverted), plus task:<taskId> body
  // docs. init() runs after both stores hydrated, so the sidecar is
  // authoritative for gated fields on restart.
  const taskProjection = new TaskProjection({
    docStore,
    tasks: taskStore,
    snapshotDebounceMs: BOARD_TIMINGS.bodySnapshotMs,
  });
  projectLoadedDoc = (doc) => taskProjection.docLoaded(doc);
  taskProjection.init();
  // The board the deploy settings name, and the people let into it.
  applySeedBoardAtBoot({ opts, taskStore, taskProjection, shareLinks, dataDir });

  // The doc revision, activity and thread-ask readers, and the settled-edit
  // hook that flags stale rows — see task-store-wiring.ts.
  wireTaskStoreReaders({ taskStore, docStore, taskProjection });

  // The done-artifact check (artifact-check.ts), advisory end to end.
  wireArtifactChecker({ taskStore, docStore, taskProjection, dataDir, opts });
  // The doc<->board membership map: which boards hold a doc, who may reach it
  // through one, and whether an agent's watch set actually covers them. One
  // subject, one module (`board-membership.ts`); `createServer` composes it
  // and does not derive any of it.
  //
  // Composed HERE, above the stall wiring, because everything it reads is
  // already built — `docStore`, both stores, and the access deps at the top of
  // this function. That is what lets `boardsForDoc` and `backTargetFor` go
  // into the wiring below as VALUES rather than as thunks over a block
  // declared later in the file.
  const {
    shareWorkspacesOf,
    collabMemberOf,
    shareLinkMemberOf,
    audienceMemberOf,
    redeemShareLink,
    boardRoleOf,
    boardAccessOf,
    personAccessOn,
    boardsForDoc,
    boardIndexForListing,
    boardsForDocIndexed,
    homeForDocIndexed,
    watchCoverageFor,
    backTargetFor,
    fileUnderBoardWorkspace,
    unfileFromDefault,
    unlinkFromEveryBoardWorkspace,
    defaultBoardWorkspaceId,
  } = createBoardMembership({
    docStore,
    taskStore,
    taskProjection,
    shares,
    shareLinks,
    boardShareTarget,
    proxiedTrustedEmails,
    boardSharingOpen: (workspaceId) => sharingGate.isBoardOpen(workspaceId),
  });

  // The stall / ready-work wiring — both per-board snapshots, the two
  // nudgers, the lead-presence monitor, the ready clock's store subscription
  // and the comment-queue bridge. One documented subsystem
  // (docs/architecture/stall-detection.md), so it is one module:
  // `stall-wiring.ts`. `createServer` composes it and arms the nudgers below;
  // it does not derive any of it.
  //
  // ONE member of the context is a FUNCTION rather than a value —
  // `reviseCallFor` — because the review gate is built further down this file
  // than this line, and it is only ever reached from a request or an event.
  // Passing it deferred is what lets this stay here: the gate is built where
  // it is because it needs `resolveWorkspaceForDoc` and the task projection,
  // and hoisting it to satisfy a declaration order would trade one ordering
  // constraint for a worse one.
  //
  // `boardsForDoc` and `backTargetFor` used to be thunks for the same
  // reason and are now values: the membership map they come from is composed
  // above this line, so there is nothing left to defer.
  // Team Lead — the fleet's spawner — is the first addressee past a dead
  // board's lead (`stall-escalation.ts`) and the scheduled wake's addressee
  // below. One id, computed once, so the two cannot name different sessions.
  const spawnerAgentId =
    opts.spawnerAgentId === null
      ? undefined
      : (opts.spawnerAgentId ?? process.env.CW_SPAWNER_AGENT_ID ?? DEFAULT_SPAWNER_AGENT_ID);
  /** Which boards a Home on another machine follows — routes/home-feed.ts. */
  const homeFeedFollowers = new HomeFeedFollowers();
  const stallWiring = createStallWiring({
    taskStore,
    taskProjection,
    docStore,
    sse,
    dispatches,
    agentWatches,
    dataDir,
    parallelismCapView,
    capSummary,
    boardsForDoc,
    feedbackOwnerBoard: createFeedbackOwner(opts.feedbackBoard, () => taskStore.listWorkspaces()),
    backTargetFor,
    reviseCallFor: (address) => reviseCallFor(address),
    releaseUnrevisedHold: (item) => releaseUnrevisedHold(item),
    externalBaseUrl: () => externalBaseUrl(),
    ...(opts.readyNudgeIdleMs !== undefined ? { readyNudgeIdleMs: opts.readyNudgeIdleMs } : {}),
    ...(opts.stallNudgeQuietMs !== undefined ? { stallNudgeQuietMs: opts.stallNudgeQuietMs } : {}),
    ...(opts.stallNow !== undefined ? { stallNow: opts.stallNow } : {}),
    ...(opts.checkInMs !== undefined ? { checkInMs: opts.checkInMs } : {}),
    ...(opts.stallBuilderSilentMultiplier !== undefined
      ? { stallBuilderSilentMultiplier: opts.stallBuilderSilentMultiplier }
      : {}),
    ...(opts.stallNudgeRepeatMs !== undefined
      ? { stallNudgeRepeatMs: opts.stallNudgeRepeatMs }
      : {}),
    ...(opts.stallEscalateMs !== undefined ? { stallEscalateMs: opts.stallEscalateMs } : {}),
    ...(opts.stallRemoteAckGraceMs !== undefined
      ? { stallRemoteAckGraceMs: opts.stallRemoteAckGraceMs }
      : {}),
    ...(spawnerAgentId !== undefined ? { spawnerAgentId } : {}),
    ...(opts.heldReviewItemMs !== undefined ? { heldReviewItemMs: opts.heldReviewItemMs } : {}),
    ...(opts.heldReleaseMs !== undefined ? { heldReleaseMs: opts.heldReleaseMs } : {}),
    ...(opts.keepMovingCadenceMs !== undefined
      ? { keepMovingCadenceMs: opts.keepMovingCadenceMs }
      : {}),
    notifyLanding: () => landingChanges.notify('boards'),
    // A dead board on another server reaches Team Lead here off its feed.
    ...(homeRemotes && opts.homeRemotes
      ? {
          remoteBoards: {
            views: () => homeRemotes.boards(),
            originOf: (id: string) => opts.homeRemotes?.config.table.get(id),
            acknowledge: (id: string, deadSince: number) => homeRemotes.acknowledge(id, deadSince),
          },
        }
      : {}),
    // …and a board here followed from another machine waits for its word.
    feedFollowed: (id) => homeFeedFollowers.followed(id),
    listeningGraceMs: opts.listeningGraceMs,
  });
  const { leadPresence, readyNudger, stallNudger } = stallWiring;
  // A lead joining or leaving reaches the machines that follow this board's
  // feed (home-lead-watch.ts). Built after the stall wiring, whose
  // `onAgentStreams` is a plain assignment this chains onto.
  const homeLeadWatch = createHomeLeadWatch({
    holds: (id) => taskStore.getWorkspace(id) !== undefined,
    status: (id) => leadStatusOf(taskStore, id),
    streams: sse,
    onEvent: (listener) => taskStore.onEvent(listener),
    onChange: () => landingChanges.notify('boards'),
    ...(opts.leadDepartureGraceMs === undefined ? {} : { graceMs: opts.leadDepartureGraceMs }),
  });

  // The scheduled-task loop (docs/architecture/scheduled-tasks.md). Built
  // beside the two nudgers because it is the third thing on this server that
  // runs on a clock rather than on a request, and armed with them below.
  // `schedulerNow` is a seam for the same reason `stallNudgeQuietMs` is one:
  // the feature IS a comparison against a clock, so a test that could not move
  // the clock would have to burn real minutes to assert anything.
  let runOutputSource = (): RunOutputSource => ({ files: () => null });
  // …and the done-task archive, a fourth clock loop (task-store-wiring.ts).
  const { taskScheduler, doneArchiver } = wireTaskClocks({
    taskStore,
    docStore,
    sse,
    opts,
    spawnerAgentId,
    runOutputSource: () => runOutputSource(),
  });
  // The late binding `DocStore` was constructed with: the bridge needs the task
  // store and the projection, which are built after `DocStore` is.
  onLiveDocEvent = stallWiring.onLiveDocEvent;

  // ── Home pane: per-person read markers + the "What's New?" brief ─────────
  // One subject, one module (`home-pane.ts`); `createServer` composes it here
  // because everything the pane reads — the stores, the doc store and the
  // summarizer seam — is in hand by this line, and the routes below take the
  // same four names off it that they used to take off this closure.
  const { homeBriefs, reviewItemsFor, sizer, homePayload, threadSeen, forYouFor } = createHomePane({
    dataDir,
    taskStore,
    docStore,
    summarizer,
    holdsComments: (ws) =>
      shareLinks.membersOf(ws).some((m) => m.access === 'comment' || m.access === 'view'),
  });
  // Which boards and docs keep their files here, so a lead stream off this
  // machine gets none of their asks. Two of the stores it reads are built
  // further down; it runs only for a frame on such a stream (ask-feed.ts).
  const localOnlyPlaces = localOnlyPlacesFrom({
    isLocalOnlySet: (setId) => attachmentPrivacy.isLocalOnly(setId),
    setOfDoc: (docId) => setOfDoc(docId),
    docKeyOf: (docId) => docStore.repos.primaryKeyFor(docStore.resolveDocId(docId)),
    projectIsLocalOnly: (repoKey) => mountStore.privacyOf(repoKey) === 'local-only',
    docIdsOf: (id) => taskStore.getWorkspace(id)?.docIds ?? [],
  });
  /** The coach: the owner's learning goals, what he is doing, and the moments
   *  it raises (coach/wiring.ts). The Coach board's lead session hears every
   *  event; with no session listening, the coach stays quiet. */
  const coachWiring = wireCoach({
    dataDir,
    docStore,
    createBoard: (name) => taskStore.createWorkspace(name).id,
    fileUnderBoard: (docId, workspaceId) => {
      fileUnderBoardWorkspace(docId, workspaceId);
    },
    label: (docId) => {
      const task = docId.startsWith('task:') ? taskStore.getTask(docId.slice(5)) : undefined;
      const ws = task?.workspaceId ?? taskStore.workspaceOfDoc(docId);
      const board = ws ? taskStore.getWorkspace(ws)?.name : undefined;
      const title = task?.title ?? docStore.get(docId)?.meta.title ?? undefined;
      return { ...(title ? { title } : {}), ...(board ? { board } : {}) };
    },
    boardName: (workspaceId) => taskStore.getWorkspace(workspaceId)?.name,
    workspaceOf: (docId) =>
      docId.startsWith('task:')
        ? taskStore.getTask(docId.slice(5))?.workspaceId
        : (taskStore.workspaceOfDoc(docId) ?? undefined),
    // Built further down; read only for a page's or a row's event.
    docBoards: { boardsOfDoc: (docId) => [...boardsForDoc(docId)] },
    leadOf: (workspaceId) => taskStore.getWorkspace(workspaceId)?.leadAgentId,
    sendToAgent: (workspaceId, agentId, frame) =>
      sse.sendToAgent(`ws~${workspaceId}`, agentId, { ...frame }),
    agentConnected: (workspaceId, agentId) => sse.agentsOn(`ws~${workspaceId}`).has(agentId),
    planBoard: () => {
      const id = crossReview.projects().planWorkspaceId;
      const board = id ? taskStore.getWorkspace(id) : undefined;
      return board ? planBoardReading(board.goals, taskStore.listGoalRows(board.id)) : undefined;
    },
    ...(opts.coachSummarizer ? { summarizer: opts.coachSummarizer } : {}),
    ...(opts.coachDigestWindowMs === undefined ? {} : { digestWindowMs: opts.coachDigestWindowMs }),
  });
  {
    const onAgentStreams = sse.onAgentStreams;
    sse.onAgentStreams = (channel, agentId) => {
      onAgentStreams?.(channel, agentId);
      const board = coachWiring.store.goalsDoc?.workspaceId;
      // The coach session is back: what waited while it was away goes now.
      if (board && channel === `ws~${board}`) coachWiring.agentStreamsChanged(board, agentId);
    };
  }
  /** The plan lead's per-item ranks and its batched feed of new asks
   *  (lead-rank-wiring.ts), over every board: the lead sees what the owner
   *  sees (the owner, 2026-10-23). */
  const leadRanks = wireLeadRanks({
    dataDir,
    planBoard: () => crossReview.projects().planWorkspaceId,
    leadOf: (workspaceId) => taskStore.getWorkspace(workspaceId)?.leadAgentId,
    boardName: (workspaceId) => taskStore.getWorkspace(workspaceId)?.name,
    goalTitle: (goalId) => taskStore.getGoalRow(goalId)?.title,
    taskWorkspace: (taskId) => taskStore.getTask(taskId)?.workspaceId,
    goalWorkspace: (rowId) => taskStore.getGoalRow(rowId)?.workspaceId,
    boardsForDoc: (docId) => boardsForDoc(docId),
    onTaskEvent: (listener) => taskStore.onEvent(listener),
    sendToAgent: (workspaceId, agentId, frame) =>
      sse.sendToAgent(`ws~${workspaceId}`, agentId, { ...frame }),
    agentConnected: (workspaceId, agentId) => sse.agentsOn(`ws~${workspaceId}`).has(agentId),
    ...(opts.askFeedWindowMs === undefined ? {} : { askWindowMs: opts.askFeedWindowMs }),
  });
  // Where each agent points, in its boards' presence rooms (agent-spots.ts).
  const agentSpots = createAgentSpots({
    boardsForDoc: (docId) => boardsForDoc(docId),
    boardAwareness: (workspaceId) =>
      docStore.peek(workspaceDocId(workspaceId))?.peekAwareness() ?? null,
    listening: (workspaceId, agentId) => sse.agentsOn(`ws~${workspaceId}`).has(agentId),
  });
  // Where the owner's attended tab is, per board, and the one an agent may
  // move (person-presence.ts). Transient: a landing is news only live.
  const personPresence = createPersonPresence({
    isOwner: (id) => isOwnerActor({ id }),
    describe: (workspaceId, spot) => describeLanding(docStore, taskStore, workspaceId, spot),
    deliver: (workspaceId, agentId, landing) =>
      sse.sendToAgentTransient(`ws~${workspaceId}`, agentId, {
        event: 'person.landed',
        ...landing,
      }),
  });
  {
    const onAgentStreams = sse.onAgentStreams;
    sse.onAgentStreams = (channel, agentId) => {
      onAgentStreams?.(channel, agentId);
      if (channel.startsWith('ws~')) agentSpots.streamsChanged(channel.slice(3));
    };
  }
  {
    const stallDocEvent = stallWiring.onLiveDocEvent;
    onLiveDocEvent = (docId, payload) => {
      stallDocEvent(docId, payload);
      leadRanks.onDocEvent(docId, payload);
    };
  }
  // One queue over every board, in project order, and the ledger that records
  // where each answered item stood in it. Composed beside the Home pane
  // because it reads that pane's own rows — the cross-board order and a
  // board's Home order are one computation.
  const crossReview = createCrossReview({
    dataDir,
    taskStore,
    docStore,
    reviewItemsFor,
    sizer,
    lastActivityOf: (w) => boardLastActivity(docStore, taskStore, w),
    spawnerAgentId: spawnerAgentId ?? null,
    remoteBoards: () =>
      homeRemotes && opts.homeRemotes
        ? remotePlanBoards(homeRemotes.boards(), opts.homeRemotes.config)
        : [],
    leadRank: leadRanks.leadRank,
    leadGoal: leadRanks.leadGoal,
    boardRank: leadRanks.boardRank,
    onError: (err) => captureServerError(err, { where: 'cross-review answer ledger' }),
  });
  /** The plan board's goals in band order: what a goal tag names, and the
   *  order Home's goal sections follow. The server-owned bucket is no goal. */
  const planGoals = (workspaceId: string | undefined) =>
    (workspaceId ? (taskStore.getWorkspace(workspaceId)?.goals ?? []) : []).filter(
      (g) => !isReservedGoalId(g.id),
    );
  const boardSummaries = createBoardSummaries({
    dataDir,
    summarizer,
    titleOf: (taskId) => taskStore.getTask(taskId)?.title,
  });
  // Rewrite a task's description through its body doc, with everything the
  // act owes — see `createRewriteTaskBody`.
  const rewriteTaskBody = createRewriteTaskBody({ taskStore, docStore, taskProjection });
  // Deploy readiness (§3.12 commit 11): uptime is measured from the same
  // events.jsonl the audit trail lives in. The monitor stamps
  // server.started now (bounding whatever outage this boot ended) and
  // beats server.tick so an idle workspace's log still has gap-analysis
  // density. Markers bypass taskStore.emit on purpose — §3.6's table has
  // no server.* rows, and SSE/MCP subscribers must not see a beat every
  // five minutes.
  const uptimeMonitor = new UptimeMonitor({
    dataDir,
    tasks: taskStore,
    ...(opts.uptimeTickMs !== undefined ? { tickMs: opts.uptimeTickMs } : {}),
  });
  uptimeMonitor.start();
  // Voice routing (§3.8), the board mic's spoken reply and the lead chat —
  // see voice-wiring.ts. The roster is built further down; a turn reads it.
  const {
    voiceLatency,
    voiceRouter,
    spokenTimings,
    agentCallbacks,
    spokenBoard,
    voiceAgentLine,
    leadChat,
    leadChatFiles,
    leadModels,
    leadSessionMirror,
    leadChatMeetings,
    leadMeetingFeed,
    spokenEngines,
    spokenRelay,
  } = wireVoice({
    opts,
    dataDir,
    promptStore,
    taskStore,
    docStore,
    taskProjection,
    sse,
    reviewItemsFor,
    displayNameFor: (agentId) => identities.displayNameFor(agentId) ?? undefined,
    leadAnswers,
    meetingEars,
    planMinutes,
    boardDocIds,
    agentSpots,
  });

  /** A path segment, decoded, answering itself rather than throwing on `%`. */
  const safeDecodeSegment = (s: string): string => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };

  /**
   * The Review ask, filed: a subject thread on the doc carrying `text` from
   * `author`, and the doc stamped as review-requested naming that thread so
   * the float can offer another ask once it is resolved. One function for
   * both triggers — the float's press and the meeting assistant hearing
   * "ask the team whether…" — so a spoken ask and a tapped one land as the
   * same thing. Null when the doc does not exist.
   */
  const fileReviewRequest = async (
    docId: string,
    author: User,
    text: string,
  ): Promise<{ threadId: string; requestedAt?: number } | null> => {
    const thread = await docStore.postComment(
      docId,
      null,
      author,
      text,
      { kind: 'subject' },
      { generate: false },
    );
    if (!thread) return null;
    const stamped = docStore.setReviewRequested(docId, author.name, thread.id);
    return { threadId: thread.id, ...(stamped.ok ? { requestedAt: stamped.requestedAt } : {}) };
  };

  /**
   * ── Addressing: one prefix, and the compat layer that keeps the old ones
   * answering. ──
   *
   * Every resource lives under the workspace it belongs to:
   *
   *   /workspaces/<workspaceId>                     the board
   *   /workspaces/<workspaceId>/docs/<docId>        a doc, of any content kind
   *   /workspaces/<workspaceId>/mockups/<docId>     a mockup's own HTML
   *   /workspaces/<workspaceId>/attachments/<setId>  a set, → its entry doc
   *
   * `/review/<docId>` and `/mockup/<docId>` are the addresses these used to
   * have. They still answer, and they always will: those URLs sit in comment
   * threads, in bookmarks, and in `entryUrl` values returned by plugin bundles
   * running in sessions nobody can restart. A 404 there reads, to the person
   * holding the link, exactly like the review having been deleted.
   */

  /** 302 with the query string preserved. `?mobile=<preset>` rides on it. */
  const redirectTo = (path: string, search: string): Response =>
    new Response(null, { status: 302, headers: { location: `${path}${search}` } });

  /**
   * The doc's own id, for a request that addressed it by a readable alias.
   *
   * The `/api/docs/<id>/…` block canonicalizes for the ~30 subroutes inside
   * it. This is for the doc routes matched OUTSIDE that block — they exist
   * because they must run before it or without a doc, and each one is a
   * place where "the alias works everywhere" quietly stopped being true.
   * `doc-id-routes.test.ts` walks the whole surface by alias so the next one
   * added without this goes red rather than out.
   *
   * Unknown ids pass through unchanged, so a 404 still reads as "no such
   * doc" rather than becoming a different error on the way.
   *
   * A name lookup only: it must not hydrate. It used to be `get(...)?.docId`,
   * and the agent event stream resolves every watched key through here when
   * it opens. After a deploy every attached session reconnects at once, so
   * one reconnect loaded each watched doc from its `.ydoc`, armed its binding
   * and read its file — on staging, three sessions watching 330 docs took the
   * server from 136MB to 1.4GB and blocked the loop for 2.6s with nothing in
   * flight. The id is all any caller here wants.
   */
  const canonicalDocId = (addressed: string): string => docStore.resolveDocId(addressed);

  /**
   * The workspace to address a doc under, or null when nothing holds it.
   *
   * Deliberately `backTargetFor`'s resolution rather than
   * `taskStore.workspaceOfDoc`: a review is filed as ONE row under its review
   * id, so a member doc is never in any `docIds` and the direct lookup answers
   * null for every file in every review — which is most of the docs there are.
   * Widening `workspaceOfDoc` itself would widen SHARE SCOPING with it, and
   * that is a security decision rather than an addressing one.
   */
  const resolveWorkspaceForDoc = (docId: string): string | null =>
    backTargetFor(docId, attachmentIdOf(docStore.peekMeta(docId) ?? {}))?.id ?? null;

  // Which boards hold a member of a collection — the one lookup the
  // workspace-scope middleware runs (workspaces-of-member.ts).
  const workspacesOfMember = createWorkspacesOfMember({
    taskStore,
    docStore,
    dataDir,
    shareWorkspacesOf,
    resolveWorkspaceForDoc,
  });

  // Browser push, and the review-item quality gate that decides whether an
  // item may be announced at all. Built HERE rather than beside the other
  // stores because the gate needs `resolveWorkspaceForDoc` and the task
  // projection, and the gate takes `announceReviewItem` rather than the
  // routes calling it — so "judged, then announced" is the wiring rather
  // than a rule two callers have to remember. See review-gate.ts.
  const { pushStore, pushNotifier, announceReviewItem } = createPushAnnounce({
    dataDir,
    externalBaseUrl,
    opts,
  });
  const {
    announceTaskReview,
    announceThreadReview,
    recordedThreadHold,
    gateThreadDeclaration,
    reviseCallFor,
    judgeReviewItem,
    judgeTaskDecision,
    judgeThreadReview,
    mergedHold,
    regateDecisionWords,
    heldFields,
    askBackOnItem,
    releaseUnrevisedHold,
  } = createReviewGate({
    docStore,
    taskStore,
    taskProjection,
    sse,
    opts,
    j,
    externalBaseUrl,
    threadUrl,
    resolveWorkspaceForDoc,
    announceReviewItem,
  });

  // An open ask that stopped applying is dropped from the queue by reading
  // its thread; its asker is told once, at the moment it stopped. See
  // review-stale-notify.ts.
  const staleAsks = createStaleAskNotifier({
    thread: (docId, threadId) => docStore.getThread(docId, threadId),
    workspaceOf: resolveWorkspaceForDoc,
    titleOf: (docId) => {
      const task = docId.startsWith('task:')
        ? taskStore.getTask(docId.slice('task:'.length))
        : undefined;
      return task?.title ?? docStore.peekMeta(docId)?.title;
    },
    sendToAgent: (channel, agentId, frame) => {
      sse.sendToAgent(channel, agentId, { ...frame });
    },
  });
  const offStaleComment = docStore.onCommentPosted(staleAsks.onCommentPosted);
  const offStaleOrphan = docStore.onThreadsOrphaned(staleAsks.onThreadsOrphaned);

  // Every attachment set that predates filing goes onto a workspace, once per
  // boot (boot-passes.ts).
  backfillAttachmentsAtBoot({ docStore, taskStore, fileUnderBoardWorkspace });

  /**
   * The origin policy every CORS decision and the cross-origin write gate
   * read, plus the wrapper that stamps the headers — see
   * request-admission.ts. Composed here because `createIdentitySetup` below
   * takes `policyFor` as an input.
   */
  /**
   * The tailnet widget door (middleware/widget-door.ts): its hostnames, and
   * where a page on one sends the person to sign in. Both derived — the
   * MagicDNS name is re-read through the same 60s cache every host decision
   * uses, and the sign-in origin is the operator's own Access-fronted host.
   * No Access host means no sign-in origin, which leaves the door refusing
   * every token-bearing route rather than pointing the popup somewhere wrong.
   */
  const widgetDoorHosts = (): readonly string[] => {
    if (opts.widgetDoorHosts) return opts.widgetDoorHosts;
    const name = tailnetHostname();
    return name ? [name] : [];
  };
  const widgetSignInOrigin = proxiedTrustedHosts[0] ? `https://${proxiedTrustedHosts[0]}` : null;

  /**
   * May this person hold a board widget token for this board? Its owner (the
   * operator allowlist), or someone whose role on it lets them comment. Both
   * `BoardRole`s comment today, so a membership row of either kind — on the
   * collaboration hostname's shares or through a redeemed link — is the
   * answer, unless its level is read-only (`route-role-rules.ts`). Asked when a
   * token is minted and on every use (`boardWidgetGrantFor`), because a
   * membership can end inside the token's 24 hours.
   */
  const mayCommentOnBoard = (workspaceId: string, email: string): boolean =>
    (collabMemberOf(workspaceId, email) || shareLinkMemberOf(workspaceId, email)) &&
    roleMeets(boardAccessOf(workspaceId, email, true), 'comment');

  /**
   * Does a board member still reach this agent: it is attached to a board
   * that is open to outside visitors and admits them (`mayCommentOnBoard`).
   * The attachment is asked first, so no other board's membership is read.
   * A share member's private conversation and their naming of a lead agent
   * ask it on every request, so a removal or a board lock ends both.
   */
  const memberReachesAgent = (email: string | undefined, agentId: string): boolean =>
    !!email &&
    taskStore
      .listWorkspaces()
      .some(
        (w) =>
          taskStore.listAttachments(w.id).some((a) => a.agentId === agentId) &&
          sharingGate.isBoardOpen(w.id) &&
          mayCommentOnBoard(w.id, email),
      );

  /** The frame-only hostname, when configured — see frame-host.ts. */
  const frameHost = opts.frameOrigin
    ? createFrameHost({
        origin: opts.frameOrigin,
        boardHosts: opts.frameBoardHosts ?? proxiedTrustedHosts,
        keys: () => frameKeys(cookieKey()),
      })
    : null;

  const { policyFor, applyCors } = createOriginPolicy({
    opts,
    proxiedTrustedHosts,
    proxiedTrustedVerifier,
    widgetDoorHosts,
  });

  // --- Email-keyed identity --- see identity-setup.ts. The roster, the
  // sign-in stores and the four predicates that answer "who is this
  // request" — one module because a session cookie and a widget token name
  // the same session and every liveness rule has to apply to both.
  const {
    identities,
    activityLock,
    emailCodes,
    sessionRevocations,
    codeSender,
    requireEmailAuth,
    requireSignInToWrite,
    accessOnlyBrowserHosts,
    emailCodeSignIn,
    webhookReplayGuard,
    emailSessionKey,
    widgetTokenKey,
    widgetBearerOf,
    widgetTokenGrantFor,
    boardWidgetGrantFor,
    clientKeyFor,
    isSecureRequest,
    sessionIdentityFor,
    sessionSignedInAtFor,
    refreshSession,
  } = createIdentitySetup({
    dataDir,
    opts,
    cookieKey,
    setTaskStoreAgentRoster: (roster) => taskStore.setAgentRoster(roster),
    // Forward reference on purpose: `server` is bound below, and every
    // predicate here is only ever asked during a request.
    requestAddress: (req) => server.requestIP(req)?.address,
    policyFor,
    mayCommentOnBoard,
  });
  commentTrustFor = createCommentTrust({
    identityOf: (id) => identities.get(id),
    boardsForDoc,
    memberOf: audienceMemberOf,
  });
  trustBoardsFor = boardsForDoc;
  commentHoldFor = createCommentHold({
    identityOf: (id) => identities.get(id),
    boardsForDoc,
    personAccessOn,
  });
  announceHeld = createHeldAnnouncer({
    boardsForDoc,
    send: (channel, frame) => sse.broadcastTransient(channel, frame, { skipAgentStreams: true }),
  });
  /** Which agent may reach which board, and bring-your-own-agent
   *  (`agent-access-wiring.ts`). */
  const { personAgentLinks, boardAgentTokens, agentGrantTokens, connectCodes, agentConnect } =
    createAgentAccess({
      dataDir,
      cookieKey,
      identities,
      personAccessOn,
      boardName: (boardId) => taskStore.getWorkspace(boardId)?.name ?? null,
      boardOpen: (boardId) => sharingGate.isBoardOpen(boardId),
      // Forward reference: called only during a request, after both exist.
      closeConnections: (memberKey) => boardTokenRoutesCtx.closeConnections(memberKey),
      sse,
    });

  /**
   * Who may reach this server, over which hostname, and as whom — see
   * request-admission.ts. Built HERE rather than beside the origin policy
   * because `accessOnlyBrowserHosts` comes out of the identity setup just
   * above, and that setup takes `policyFor` as an input: the two halves of
   * this one subject sit on either side of it.
   */
  /** The folders each walled lead works in; every bound read, stat and
   *  write under them is re-checked against it (`board-socket-roots.ts`). */
  const boardSocketRoots = new BoardSocketRoots(boardSocketRootsPath(dataDir));
  const removeLeadBindGuard = boundFiles.guards.add(boardSocketRoots);
  /** The core room hosts every revoke rechecks (collab-rooms.ts). */
  const collabRooms = new CollabRooms();
  /** Which boards' sockets the collab core serves, and the core's room host
   *  over the doc store's live docs (D1 step 5). */
  const collabCoreSwitch = new CollabCoreSwitch({
    dataDir,
    // Set, the environment fixes the server-wide setting; unset, the owner's
    // runtime switch in the data folder decides (`collab-core-switch.ts`).
    fixed: opts.collabCore ?? parseCollabCoreEnv(process.env.CW_COLLAB_CORE),
    defaultOn: opts.collabCoreDefault ?? parseCollabCoreDefault(process.env.CW_COLLAB_CORE_DEFAULT),
    knownBoards: () => taskStore.listWorkspaces().map((w) => w.id),
  });
  const collabCorePath = new CollabCorePath({
    getDoc: (id) => docStore.peek(id),
    rooms: collabRooms,
  });
  // History rides the board's core switch: a board doc by its own id, any
  // other doc by the boards it sits on.
  historyScope = (doc) => {
    if (!collabCoreSwitch.serverWide || !collabCoreSwitch.anyBoardOn()) return false;
    if (doc.docId.startsWith('ws:')) return collabCoreSwitch.usesCore(doc.docId.slice(3));
    for (const ws of boardsForDoc(doc.docId)) if (collabCoreSwitch.usesCore(ws)) return true;
    return false;
  };
  collabCoreSwitch.onChange(() => docHistory.scopeChanged());
  // The board's open pages pick their presence strip from this, so they hear
  // a switch at once, whoever made it. Pages only: no agent acts on which
  // strip a page draws, and each frame costs a session a turn.
  collabCoreSwitch.onChange((workspaceId) => {
    const frame = {
      event: COLLAB_CORE_CHANGED,
      workspaceId,
      ...collabCoreView(collabCoreSwitch, workspaceId),
    };
    sse.broadcastTransient(`ws~${workspaceId}`, frame, { skipAgentStreams: true });
  });
  /** The threads those tokens opened, which the org relay checks a sender by. */
  const threadOpenerProofs = new ThreadOpenerProofs(threadOpenerProofsPath(dataDir));

  const { admit } = createRequestAdmission({
    opts,
    j,
    shares,
    sharingGate,
    boardShareTarget,
    cfAccessVerifier,
    staticAccessVerifier,
    collabAccessVerifier,
    shareLinkVerifier,
    proxiedTrustedVerifier,
    accessTunnelHosts,
    proxiedTrustedHosts,
    shareLinkHosts,
    recallCallbackHost,
    accessOnlyBrowserHosts,
    loopbackSkipsAccess: opts.loopbackSkipsAccess ?? false,
    proxiedTrustedEmails,
    // Read at request time; the notice is built further down.
    sharingOffDoor: (method, pathname) =>
      sharingOffDoorAllows(method, pathname, sharingNotice.openCard()),
    shareWorkspacesOf,
    collabMemberOf,
    shareLinkMemberOf,
    redeemShareLink,
    boardRoleOf,
    boardAccessOf,
    rolesModeOf: (workspaceId) => shareLinks.rolesModeOf(workspaceId),
    listBoards: () => taskStore.listWorkspaces(),
    safeDecodeSegment,
    withReviewUrl,
    recallRelay,
    widgetDoorHosts,
    widgetSignInOrigin,
    widgetBearerOf,
    boardWidgetGrantFor,
    docTypeOf: (docId) => docStore.peekMeta(docId)?.type,
    // Forward reference on purpose: `server` is bound below, and the peer
    // address is only ever asked during a request. Same shape, and the same
    // reason, as the identity setup's own `requestAddress` above.
    requestAddress: (req) => server.requestIP(req)?.address,
    frameHost,
    boardAgentGrantFor: (bearer, via) =>
      bearer.startsWith('at3.')
        ? agentGrantTokens.verify(bearer, via)
        : boardAgentTokens.verify(bearer),
    boardAgentHeld: (tokenId) => boardAgentTokens.isHeld(tokenId),
    noteBoardAgentRequest: (grant, pathname, method) =>
      agentConnect.noteRequest(grant, pathname, method),
    boardLeadOf: (boardId) => taskStore.getWorkspace(boardId)?.leadAgentId,
    // Forward references, as above: the board sockets are opened below, and
    // the agent-token key is derived further down.
    boardOfSocket: (req) => boardSockets?.boardOf(req) ?? null,
    agentOfToken: (bearer) => verifyAgentToken(bearer, agentTokenKeyFor())?.agentId ?? null,
    signInDoor,
  });

  /**
   * What an open socket does — see socket-handlers.ts. The partner of the
   * upgrade run: that decides a socket may open and what is stamped on it,
   * this is the trio Bun calls afterwards. Composed with the other factories
   * because all three stores it reads are built above; the stores themselves
   * are passed, never anything read out of them, so every frame sees the
   * state as it is when the frame arrives.
   */
  // A mock's or app's own voice and ears, on the spoken reply's engines
  // (`app-voice/`). Its token's key is derived from the cookie key, so a
  // restart keeps the tokens in open frames valid.
  const appVoiceKey = () => appVoiceTokenKey(cookieKey());
  const mintAppVoice = (workspaceId: string, docId: string, at?: number) =>
    mintAppVoiceToken(appVoiceKey(), workspaceId, docId, at);
  const appVoiceSeed = (workspaceId: string, docId: string) => ({
    socket: appVoiceSocketPath(workspaceId, docId),
    ...mintAppVoice(workspaceId, docId),
  });
  const appVoiceRelay = new AppVoiceRelay({
    engines: spokenEngines,
    sayFor: appSayer(docStore),
    mint: (workspaceId, docId) => mintAppVoice(workspaceId, docId),
    // CW_APP_VOICE_DAILY_LISTEN_S and CW_APP_VOICE_DAILY_SPEAK_CHARS (`limits.ts`).
    limits: appVoiceLimitsFromEnv(process.env),
  });

  // An attached app's shared state (`app-state/`): a token of its own,
  // derived from the cookie key as the voice token's is.
  const appStateKey = () => appStateTokenKey(cookieKey());
  const mintAppState = (workspaceId: string, docId: string, viewer: string, role: AppStateRole) =>
    mintAppStateToken(appStateKey(), workspaceId, docId, viewer, role);
  const appStateRelay = new AppStateRelay({
    docOf: (docId) => docStore.get(docId)?.ydoc ?? null,
    mint: mintAppState,
  });

  const socketHandlers = createSocketHandlers({
    docStore,
    meetingRelay,
    recallRelay,
    voiceRelay,
    spokenRelay,
    appVoiceRelay,
    appStateRelay,
    core: collabCorePath,
    onFirstClientSocket: opts.onFirstClientSocket,
    onBoardRoomOpen: (workspaceId, awareness) => {
      agentSpots.restore(workspaceId, awareness);
      personPresence.attach(workspaceId, awareness);
    },
  });

  /**
   * Whose name goes on a write — see request-attribution.ts. Composed
   * directly below admission because that is the order the two RUN in: the
   * gate proves who the boundary saw, and attribution ranks those proofs
   * against what the body claims. It is the one member of this split that
   * chains rather than composes — its per-request input is the admission
   * result, so it cannot be called until the gate has answered.
   */
  // The presence and addressee rosters, and the resolvers a comment's `to`,
  // `mentions` and assignee go through (roster-wiring.ts).
  const {
    presenceRoster,
    addresseeRoster,
    addresseesFor,
    assigneeFor,
    assigneeWarningFor,
    unprovenBrowserAuthor,
  } = wireRosters({
    identities,
    taskStore,
    personAccessOn,
    boardsForDoc,
    requestAddress: (req) => server.requestIP(req)?.address,
  });
  const { attributeRequest } = createRequestAttribution({
    identities,
    taskStore,
    sessionIdentityFor,
    widgetBearerOf,
    widgetTokenGrantFor,
    j,
    unprovenBrowserAuthor,
  });

  /**
   * Which page or asset an address gets — see routes/shell-static.ts. Composed
   * HERE rather than beside the other helpers because `emailCodeSignIn`
   * comes out of the identity setup just above, and the landing page's
   * counter comes out of the Home pane above that.
   */
  const { serveShellRoutes } = createShellStatic({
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
    landingReview: async () => {
      const q = await crossReview.queue();
      // Fire and forget: the page shows what is stored, and a sentence that
      // arrives now is on the next load. Each refresh declines unless due.
      for (const p of q.projects) {
        if (!p.remote) void boardSummaries.refresh({ id: p.workspaceId, name: p.name });
      }
      // Rows on other servers the lead has ranked or tagged join the goal
      // view in rank order (landing-remote.ts).
      const remote = homeRemotes ? remotePlacedItems(homeRemotes.boards(), leadRanks.ranks) : [];
      const rankOf = new Map(q.projects.map((p) => [p.workspaceId, p.rank]));
      return {
        items: mergeRemotePlaced(q.items, remote, rankOf),
        rankOf,
        summaryOf: (id) => boardSummaries.read(id),
        goals: planGoals(q.planWorkspaceId).map((g) => ({ id: g.id, title: g.title })),
        ...(q.planWorkspaceId ? { planWorkspaceId: q.planWorkspaceId } : {}),
      };
    },
    defaultBoardWorkspaceName: DEFAULT_BOARD_WORKSPACE_NAME,
    // Started further down, with the other registered features; the page
    // reads it at request time.
    landingInbox: (rankOf) => features.inbox.landingSection(rankOf),
    landingRemote: (review) =>
      homeRemotes
        ? renderRemoteReview(
            inProjectOrder(homeRemotes.boards(), review.rankOf),
            Date.now(),
            placedRemoteKeys(review),
          )
        : '',
    landingBoards: (local) => (homeRemotes ? withRemoteBoards(local, homeRemotes.boards()) : local),
    appVoiceSeed,
  });

  /** This server's side of Home across servers — see routes/home-feed.ts. */
  const homeFeedCtx: HomeFeedRoutesContext = {
    sse,
    boardName: (id) => taskStore.getWorkspace(id)?.name,
    feed: async (id) => {
      const { items } = await crossReview.queue();
      const board = taskStore.getWorkspace(id);
      return homeFeedOf(
        id,
        board?.name ?? id,
        items,
        stallWiring.deadBoard(id),
        homeLeadWatch.read(id),
        board ? boardLastActivity(docStore, taskStore, board) : undefined,
      );
    },
    verifier: staticAccessVerifier,
    clientId: opts.homeFeedClientId,
    peerAddress: (req) => server.requestIP(req)?.address ?? undefined,
    // `at2` only: a board-scoped token for the board the feed path names.
    boardGrantFor: (bearer) => (bearer.startsWith('at2.') ? boardAgentTokens.verify(bearer) : null),
    teamLeadAgentId: () => spawnerAgentId,
    accessInFront: () => signInDoor.effectiveMode() !== 'better-auth',
    // These families answer above admission, so they ask the master switch
    // themselves (`refuseWhileExternalAccessOff`, routes/home-feed.ts).
    externalAccessOpen: () => sharingGate.isEnabled(),
    ackEscalation: (id, deadSince) => stallWiring.holdByRemoteTeamLead(id, deadSince),
    followers: homeFeedFollowers,
    j,
  };

  /** A board pushed from the Mac, on a project machine only — routes/board-import.ts. */
  const boardImportCtx = boardImportRoutesContext(opts.boardImport, {
    ...{ dataDir, verifier: staticAccessVerifier, j },
    externalAccessOpen: () => sharingGate.isEnabled(),
    port: () => server.port ?? port,
  });

  /** The GitHub proxy on the Mac, for the boards that have one — routes/git-proxy-link.ts. */
  const gitProxy = new ProxyLink(opts.gitPush?.proxyTimings);
  const gitProxyLinkCtx: GitProxyLinkRoutesContext = {
    ...{ dataDir, proxy: gitProxy, caller: homeFeedCtx, j },
    boardExists: (id) => taskStore.getWorkspace(id) !== undefined,
  };

  /** GitHub events for boards that hold no GitHub token — routes/github-hub.ts. */
  const githubHubCtx: GithubHubRoutesContext = {
    hub: new GithubHub(githubHubPath(dataDir), () => githubPushKeyKey(cookieKey())),
    boardExists: (id) => taskStore.getWorkspace(id) !== undefined,
    caller: homeFeedCtx,
    heldBoardToken: (bearer) => {
      const claims = bearer.startsWith('at2.') ? boardAgentTokens.verify(bearer) : null;
      return claims !== null && boardAgentTokens.isHeld(claims.tokenId);
    },
    deliver: (boardId, frame) => {
      let reached = 0;
      for (const agentId of sse.agentsOn(`ws~${boardId}`)) {
        reached += sse.sendToAgent(`ws~${boardId}`, agentId, { ...frame });
      }
      return reached;
    },
    onMerge: (boardId, pr) => moveTasksForMergedPr(taskStore, boardId, pr),
    j,
    safeJson,
  };

  /**
   * The requests that end in a connection rather than a body — see
   * routes/upgrade-stream.ts. Composed HERE because `requireSignInToWrite` comes out
   * of the identity setup above and `policyFor` out of the origin policy
   * above that; everything else it reads is a store built with the rest.
   *
   * `server` is a forward reference, the same shape `requestAddress` uses two
   * blocks down: `Bun.serve` has not returned yet, and it is narrowed to
   * `upgrade` so this module can take a connection over and nothing else.
   */
  /**
   * The agent-stream proof, shared by the three routes that speak it: the
   * mint, the durable watch set, and the multiplexed stream. Derived lazily
   * from the one key file, cached like every other protocol key here.
   */
  let agentTokenKeyCache: string | null = null;
  const agentTokenKeyFor = (): string => {
    agentTokenKeyCache ??= deriveAgentTokenKey(cookieKey());
    return agentTokenKeyCache;
  };
  const requireAgentToken = opts.requireAgentToken ?? false;
  /** One warning per agent id per route for the whole process life. */
  const warnLegacyAgentCaller = createLegacyAgentWarner();
  const warnRefusedMint = createRefusedMintWarner();
  const identifyAgentCaller = (req: Request) => {
    const peer = server.requestIP(req);
    if (!peer) return Promise.resolve({ ok: false as const, reason: 'no peer socket' });
    return (opts.identifyAgentCaller ?? identifyCallerAgent)(peer, server.port ?? 0);
  };

  /** An agent's queued comments, sent on a heartbeat or when its stream
   *  joins a board (parked-comments.ts). */
  const parkedComments = createParkedComments({
    takeQueuedComments: (ws, agentId) => taskStore.takeQueuedComments(ws, agentId),
    clearCommentEmitted: (ws, id) => taskStore.clearCommentEmitted(ws, id),
    sendToAgent: (channel, agentId, frame) => sse.sendToAgent(channel, agentId, frame),
    markDelivered: (d, t, c, at) => docStore.docThreads.markCommentDelivered(d, t, c, at),
    announce: (channel, f) => sse.broadcastTransient(channel, f, { skipAgentStreams: true }),
    boardsForDoc,
  });

  const { serveUpgradeAndStreamRoutes } = createUpgradeStream({
    server: { upgrade: (req, options) => server.upgrade(req, options) },
    docStore,
    taskStore,
    sse,
    agentWatches,
    parkedComments,
    watchKeyExists,
    recallRelay,
    policyFor,
    requireSignInToWrite,
    isValidDocId,
    canonicalDocId,
    fileUnderBoardWorkspace,
    boardAccessOf,
    rolesModeOf: (workspaceId) => shareLinks.rolesModeOf(workspaceId),
    usesCollabCore: (workspaceId) => collabCoreSwitch.usesCore(workspaceId),
    workspacesOfMember,
    j,
    requestAddress: (req) => server.requestIP(req)?.address,
    agentTokenKey: agentTokenKeyFor,
    requireAgentToken,
    warnLegacyAgentCaller,
    appVoiceToken: (token, workspaceId, docId) =>
      checkAppVoiceToken(appVoiceKey(), token, workspaceId, docId),
    appStateToken: (token, workspaceId, docId) =>
      checkAppStateToken(appStateKey(), token, workspaceId, docId),
    frameOrigin: frameHost?.origin ?? null,
    presenceRoster,
    // The lead hears every board on this machine; a stream off it gets no
    // ask from a local-only board or doc (ask-feed.ts).
    offBoxView: (payload) => {
      const addressed = offBoxAddressedView(payload, localOnlyPlaces);
      return addressed
        ? offBoxAskView(
            addressed,
            (ask) =>
              localOnlyPlaces.board(ask.workspaceId) ||
              (ask.row.kind !== 'task-review' && localOnlyPlaces.doc(ask.row.docId)),
          )
        : undefined;
    },
  });
  /**
   * What the operator routes read instead of this closure's scope. Built
   * once — every collaborator in it is long-lived.
   */
  const opsRoutesCtx: OpsRoutesContext = {
    docStore,
    pluginRefresher,
    deployer,
    pushStore,
    pushNotifier,
    webhookLog,
    // The note-taker's week, walked per request. One window for every
    // reader, so the health check and a person curling the route are looking
    // at the same claim.
    notesQualityRollup: () =>
      rollupNotesQuality(dataDir, { now: Date.now(), windowMs: NOTES_QUALITY_WINDOW_MS }),
    // A week of blocking answers off the ledger, per request like the above.
    blockingWait: () => {
      const now = Date.now();
      return blockingWait(crossReview.ledger.read(now - BLOCKING_WAIT_WINDOW_MS), now);
    },
    remoteBoards: () => (homeRemotes ? homeRemotes.boards() : null),
    // The OTHER claim `GET /api/deploy` answers: not "did the last deploy
    // come up" but "is this process bound and discoverable, now". Both halves
    // are read per request — `Bun.serve` has not returned when this object is
    // built, and the discovery slot can change hands under a running server.
    liveness: () =>
      describeLiveness({
        boundPort: boundAt === null ? null : (server.port ?? port),
        boundAt,
        pid: process.pid,
        discovery: readDiscoveryEntry(),
      }),
    ownerSignIn: () => ownerSignIn.read(),
    signInModes: () => ({
      configured: signInDoor.mode,
      effective: signInDoor.effectiveMode(),
      google: boardSignIn?.googleVia ?? null,
      origin: boardSignIn?.origin ?? null,
    }),
    j,
    safeJson,
    requestAddress: (req) => server.requestIP(req)?.address,
  };

  // Open pages hear that a REST-fed list they drew is stale: the Library,
  // members, a review's sidebar, the voice page and the prompts settings
  // (page-nudges.ts). Wired after the stall wiring, whose `onAgentStreams`
  // is a plain assignment this chains onto.
  const pageNudger = createPageNudger({
    send: (channel, frame) => sse.broadcastTransient(channel, frame, { skipAgentStreams: true }),
    coalesceMs: BOARD_TIMINGS.pageNudgeMs,
  });
  const pageNudges = wirePageNudges({
    nudger: pageNudger,
    docStore,
    taskStore,
    // A task's or a board's own doc is never a Library row.
    boardsHolding: (docId) =>
      docId.startsWith('task:') || docId.startsWith('ws:') ? [] : [...boardsForDoc(docId)],
    shareLinks,
    sse,
  });

  /** The words this server's prompts run on — the settings page's data. */
  const promptRoutesCtx: PromptRoutesContext = {
    promptStore,
    j,
    safeJson,
    stream: () => openSseStream(sse, PROMPTS_CHANNEL),
    onWritten: pageNudges.promptsChanged,
  };

  // An open review follows its folder on disk while a page holds its stream
  // (folder-watch.ts); the refresh's own `onSetRescanned` nudges the page.
  const folderWatches = createFolderWatches(
    {
      sourceOf: (setId) => liveSourceOf(docStore.list(), setId),
      refresh: (setId) => docStore.refreshWorkspace(setId),
    },
    {
      settleMs: BOARD_TIMINGS.folderSettleMs,
      maxWaitMs: BOARD_TIMINGS.folderMaxWaitMs,
      ...(watchCanWedge() ? { watch: timerWatch(BOARD_TIMINGS.folderPollMs) } : {}),
    },
  );
  const unwatchStreams = sse.watchStreams((channel) => {
    if (channel.startsWith('ws~')) folderWatches.sync(channel.slice(3), sse.pagesOn(channel));
  });

  /** The cross-board review queue and its wait report — trusted-local only. */
  const reviewQueueRoutesCtx: ReviewQueueRoutesContext = {
    crossReview,
    boardName: (id) => taskStore.getWorkspace(id)?.name,
    sizePrefs: new ReviewSizePrefs(dataDir),
    ranks: leadRanks.ranks,
    onRanked: landingChanges.notify,
    // A board lead's rank reorders that board's own queue: its open pages
    // re-read it. Wordless and pages only, like `thread.seen`.
    onBoardRanked: (workspaceId) =>
      sse.broadcastTransient(
        `ws~${workspaceId}`,
        { event: REVIEW_QUEUE_RANKED_EVENT },
        { skipAgentStreams: true },
      ),
    ...(homeRemotes ? { remoteBoards: () => homeRemotes.boards() } : {}),
    refuseNonLocal: (req) => refuseNonLocalAgentCaller(req, server.requestIP(req)?.address),
    leadOf: (workspaceId) => taskStore.getWorkspace(workspaceId)?.leadAgentId,
    planGoalIds: (workspaceId) => planGoals(workspaceId).map((g) => g.id),
    // The rank is held to the lead's token always, like an inbox post.
    authorizeAgent: (req, agentId) =>
      authorizeAgentCaller({
        agentId,
        req,
        address: server.requestIP(req)?.address,
        key: agentTokenKeyFor(),
        requireToken: true,
      }),
    sessionIdentityId: (req) => sessionIdentityFor(req)?.id ?? null,
    renderPage: () => renderReviewsShell(browserSentry, readAppAssetManifest(markdownAppDist)),
    pageHeaders: HTML_SHELL_HEADERS,
    j,
    safeJson,
  };

  /** The voice page and its agent list — the owner's alone (routes/voice-page.ts). */
  const ownerVoiceAgents = () =>
    voiceAgentList({
      boards: () =>
        taskStore
          .listWorkspaces()
          .filter((w) => !isRetired(w))
          .map((w) => ({
            id: w.id,
            name: w.name,
            ...(w.leadAgentId ? { leadAgentId: w.leadAgentId } : {}),
          })),
      attachments: (ws) => taskStore.listAttachments(ws),
      displayName: (id) => identities.displayNameFor(id) ?? undefined,
    });
  const voicePageRoutesCtx: VoicePageRoutesContext = {
    agents: ownerVoiceAgents,
    renderPage: () => renderVoiceShell(browserSentry, readAppAssetManifest(markdownAppDist)),
    pageHeaders: HTML_SHELL_HEADERS,
    stream: () => openSseStream(sse, VOICE_CHANNEL),
    j,
  };
  /** The voice conversation API: OpenAI chat over a voice token (routes/voice-api.ts). */
  const voiceApiRoutesCtx: VoiceApiRoutesContext = {
    chat: new VoiceChat(
      workspacesVoiceAgents({
        boards: ownerVoiceAgents,
        line: voiceAgentLine,
        leads: leadAnswers,
        newId: () => cryptoId('vt'),
      }),
    ),
    tokens: new VoiceApiTokens(voiceTokensPath(dataDir), () => voiceApiTokenKey(cookieKey())),
    speakerName: (subject) =>
      identities.displayNameFor(subject) ?? ownerDisplayNames()[0] ?? 'The owner',
    mintSubject: () => ownerIdentityIds()[0] ?? 'owner',
    j,
  };

  // The registered features (routes/features.ts): each family's stores, its
  // routes at the position Incoming Messages held in the chain, and its stop.
  // Started HERE, where the inbox's route context was built — the first
  // family moved behind them, and the last of its readers to exist.
  /** A board that exists and is not retired: where an owner notice may sit. */
  const isBoardLive = (workspaceId: string): boolean => {
    const w = taskStore.getWorkspace(workspaceId);
    return w !== undefined && !isRetired(w);
  };
  /** Live boards for an owner notice when the catch-all refuses it, best first. */
  const ownerNoticeFallbacks = (): string[] =>
    rankFallbackBoards(
      taskStore.listWorkspaces().map((w) => ({
        id: w.id,
        retired: isRetired(w),
        shared: boardIsShared(w.id),
        activeAt: lastBoardActivityAt(w, taskStore.listTasks(w.id)),
      })),
    );
  /** Marked private either way there is: the sharing lock, or a file set or
   *  project on the board that keeps its bytes here. "Could not tell" is yes. */
  const boardIsPrivate = (workspaceId: string): boolean => {
    try {
      return sharingGate.isBoardLocked(workspaceId) || localOnlyPlaces.board(workspaceId);
    } catch {
      return true;
    }
  };
  const features = startServerFeatures({
    dataDir,
    opts,
    taskStore,
    identities,
    notifyLanding: (part) => landingChanges.notify(part),
    requestAddress: (req) => server.requestIP(req)?.address,
    // Forward reference: the board sockets are opened below.
    boardOfSocket: (req) => boardSockets?.boardOf(req) ?? null,
    personAccessOn,
    gitProxy,
    agentTokenKey: agentTokenKeyFor,
    cookieKey,
    ownerNoticeBoards: () => {
      const first = defaultBoardWorkspaceId();
      return [first, ...ownerNoticeFallbacks().filter((b) => b !== first)];
    },
    isBoardLive,
    homeProjects: () => crossReview.projects().projects,
    boardIsPrivate,
    boardTokenHeld: (tokenId) => boardAgentTokens.isHeld(tokenId),
    settingsPage: (title) =>
      new Response(renderAccessShell(browserSentry, readAppAssetManifest(markdownAppDist), title), {
        headers: HTML_SHELL_HEADERS,
      }),
    pageStream: (channel) => openSseStream(sse, channel),
    nudgePage: (channel, event) => pageNudger.nudge(channel, event),
    j,
    safeJson,
  });

  /** The coach's pages, stream and the session's moments (routes/coach.ts). */
  const coachRoutesCtx: CoachRoutesContext = {
    wiring: coachWiring,
    boardExists: (workspaceId) => taskStore.getWorkspace(workspaceId) !== undefined,
    docOnBoard: (workspaceId, docId) =>
      docId.startsWith('task:')
        ? taskStore.getTask(docId.slice(5))?.workspaceId === workspaceId
        : (taskStore.getWorkspace(workspaceId)?.docIds ?? []).includes(docId),
    refuseNonLocal: (req) => refuseNonLocalAgentCaller(req, server.requestIP(req)?.address),
    j,
    safeJson,
  };

  /**
   * The repo registry — checkouts of a project, and which copy of a doc is
   * live. Loopback-only, for the same reason the deploy route is: every value
   * it hands back is a path on this machine.
   */
  const repoRoutesCtx: RepoRoutesContext = {
    docStore,
    j,
    safeJson,
    requestAddress: (req) => server.requestIP(req)?.address,
  };

  /**
   * Mounted project folders — the lead's mount table and the address every
   * file in it answers at. Built on the doc store's repo registry, because a
   * mounted file's address is derived the same way a document's identity is:
   * the repo plus the path from its root.
   */
  const mountStore = new MountStore(dataDir, docStore.repos);
  docStore.setMountedFolderLookup((abs) => mountedFolderHolding(mountStore, abs));
  /**
   * Which attachment sets keep their files on this machine
   * (`attachment-privacy.ts`). One gate reads it for every address that
   * reaches into a set, right after admission and above the upgrades, so a
   * local-only set's file, file list, socket and stream are refused to every
   * caller that is not on the box by the same line.
   */
  const attachmentPrivacy = new AttachmentPrivacyStore(dataDir);
  const setOfDoc = (docId: string): string | undefined => {
    const meta = docStore.peekMeta(docStore.resolveDocId(docId));
    return meta ? (meta.setId ?? meta.workspaceId) : undefined;
  };
  const localOnlyGate = {
    isLocalOnlySet: (setId: string) => attachmentPrivacy.isLocalOnly(setId),
    setOfDoc,
    docOfReviewItem: (itemId: string) => parseThreadReviewItemId(itemId)?.docId,
  };
  const docWithheldFrom = (req: Request, docId: string): boolean =>
    attachmentPrivacy.isLocalOnly(setOfDoc(docId)) &&
    !isOnBox(req.headers, server.requestIP(req)?.address ?? undefined);
  const mountRoutesCtx: MountRoutesContext = {
    mounts: mountStore,
    j,
    safeJson,
    requestAddress: (req) => server.requestIP(req)?.address,
  };

  // A reader opened a project file: what a run's output item waits on.
  const noteOpened = (ws: string, relPath: string): void =>
    noteOutputOpened(taskStore, ws, relPath, SCHEDULER_ACTOR, (m) => console.error(m));
  /** The board's Library — its meetings and its project's files, and the
   *  verb that opens a project file nobody has bound yet. */
  const libraryRoutesCtx: LibraryRoutesContext = {
    docStore,
    taskStore,
    taskProjection,
    mounts: mountStore,
    dataDir,
    j,
    safeJson,
    unfileFromDefault,
    markdownFiles: createMarkdownLister(),
    requestAddress: (req) => server.requestIP(req)?.address,
    isLocalOnlySet: (setId) => attachmentPrivacy.isLocalOnly(setId),
    onOpened: noteOpened,
  };
  const libraryOutputSource = () =>
    libraryRunOutputSource(libraryRoutesCtx, (id) => taskStore.getWorkspace(id));
  runOutputSource = libraryOutputSource;
  // The doc page's open of the file a doc holds, and what its dock offers.
  const pageOpened = (ws: string, docId: string, owner: boolean) => {
    // The project walk is paid only on a board with a run's item standing.
    const waiting = taskStore.listTasks(ws).some((t) => t.schedule?.state?.output?.item);
    const relPath = waiting ? libraryOutputSource().fileOf(ws, docId) : undefined;
    if (relPath !== undefined) noteOpened(ws, relPath);
    const readable = relPath === undefined ? undefined : itemsLinking(taskStore, ws, relPath);
    return boardLinkedItems(ws, docId, taskStore, docStore, readable, owner);
  };

  /** The migration verb: one board doc into its project's folder, same doc. */
  const docMoveRoutesCtx: DocMoveRoutesContext = {
    docStore,
    mounts: mountStore,
    dataDir,
    isRecording: (docId) => meetingStore.active(docId) !== undefined,
    j,
    safeJson,
    isValidDocId,
  };

  // Where a board's meetings file and what its project has mounted, one
  // project resolution for both (board-project.ts).
  const { meetingHomeFor, mountsBriefFor } = createBoardProject({
    taskStore,
    docStore,
    mountStore,
    requestAddress: (req) => server.requestIP(req)?.address,
  });

  /** A review's own files — thread roll-up, grouped diff, tree, lazy opens. */
  const reviewFileRoutesCtx: ReviewFileRoutesContext = { docStore, j, safeJson };

  /** The chat-audit counters — one store, read and written by two routes. */
  const chatAuditRoutesCtx: ChatAuditRoutesContext = { chatAudit, j, safeJson };

  /** Home's "Not on a task" list — the board's unplaced-note log, per agent. */
  const boardAgentNotesRoutesCtx: BoardAgentNotesRoutesContext = { agentNoteLog, agentNotes, j };

  /** Recall's signed webhook — bot status changes and calendar sync events,
   *  which arrive on the same endpoint because webhooks are workspace-level
   *  at the vendor. */
  const recallWebhookRoutesCtx: RecallWebhookRoutesContext = {
    recallRelay,
    calendarSync,
    webhookReplayGuard,
    meetingBotWebhookSecret: opts.meetingBotWebhookSecret,
    j,
  };

  /** Setup 4's custom-LLM route — armed only while the agent is built. */
  const voiceAgentLlmRoutesCtx: VoiceAgentLlmRoutesContext = {
    callbacks: agentCallbacks,
    llmSecret: opts.spokenReply?.agent?.llmSecret ?? null,
    j,
  };

  /** The archive family — the four archive/unarchive routes and the
   *  review-only delete the board delete two positions below still calls. */
  const archiveRoutesCtx: ArchiveRoutesContext = {
    docStore,
    taskStore,
    taskProjection,
    dataDir,
    j,
    safeJson,
    unlinkFromEveryBoardWorkspace,
    canonicalDocId,
  };
  const { handleArchiveRoutes } = createArchiveRoutes(archiveRoutesCtx);

  /**
   * The hosted MCP connector — see connector/host.ts. Each agent it hosts
   * reads its event stream in-process, through the same function
   * `/events/agent/<id>` answers with, and calls REST over loopback like the
   * stdio child did, so every REST gate sees what it always saw.
   */
  /** Whether a watch key is on one board: the board, one of its tasks, or a doc it holds. */
  const watchKeyOnBoard = (key: string, boardId: string): boolean => {
    if (key === `ws:${boardId}`) return true;
    if (key.startsWith('task:')) {
      return taskStore.getTask(key.slice('task:'.length))?.workspaceId === boardId;
    }
    return shareWorkspacesOf(key).includes(boardId);
  };
  /** The newest value a remote session presented at `/mcp` for each board
   *  agent token, by token id: what that hosted session's REST calls carry
   *  (routes/mcp-connector.ts). Memory only, like the held tokens. */
  const presentedBoardTokens = new Map<string, string>();
  const connectorHost = createConnectorHost({
    createSession: hostedSessionFactory({
      baseUrl: () => `http://127.0.0.1:${server.port}`,
      // A session opened on a board's socket reads only that board's keys.
      openAgentEvents: (agentId, lastEventId, boardId) =>
        openAgentMuxStream({
          bus: sse,
          agentId,
          keys: () =>
            agentWatches
              .list(agentId, watchKeyExists)
              .watches.map((w) => w.key)
              .filter((key) => boardId === undefined || watchKeyOnBoard(key, boardId)),
          channelFor: (key) => channelForWatchKey(key, canonicalDocId),
          cursors: parseMuxCursor(lastEventId ?? undefined),
          onWatchSetChanged: (cb) => agentWatches.onChange(agentId, cb),
          onBoardJoined: (workspaceId) => parkedComments.offer(workspaceId, agentId),
        }),
      // Hosted sessions mint in-process: their REST calls come from this
      // process, which the loopback mint refuses (auth/agent-caller.ts). The
      // identity is the one `/mcp`'s own gate already settled: it took that
      // agent's token to get in.
      mintAgentToken: (agentId) => mintAgentToken(agentId, agentTokenKeyFor()),
      // A board socket session's REST calls carry a board token kept here,
      // never handed to the lead (connector/board-token-lease.ts).
      boardToken: (agentId, boardId) =>
        boardTokenLease(boardAgentTokens, agentId, boardId, (line) => console.error(line)),
      presentedBoardToken: (tokenId) => presentedBoardTokens.get(tokenId) ?? null,
      isConfined: features.inbox.isConfined,
      log: (...args) => console.error('[connector]', ...args),
    }),
    fallbackPluginVersion: () => readReleasedPluginVersion() ?? '0.0.0',
    log: (...args) => console.error(...args),
  });

  /** What the two agent-id-keyed routes read instead of this closure's
   *  scope — the watch set, the roster and the store a merge moves. */
  const agentIdentityRoutesCtx: AgentIdentityRoutesContext = {
    personAgentLinks,
    agentWatches,
    identities,
    taskStore,
    j,
    safeJson,
    requestAddress: (req) => server.requestIP(req)?.address,
    watchKeyExists,
    watchCoverageFor,
    canonicalDocId,
    watchKeyOnBoard,
    agentTokenKey: agentTokenKeyFor,
    requireAgentToken,
    warnLegacyAgentCaller,
    identifyAgentCaller,
    warnRefusedMint,
  };

  /** A person's private conversation with their own lead agent
   *  (routes/private-messages.ts). The agent's messages ride one board's
   *  stream and queue: the board it leads, else one it is live on, else
   *  any it is attached to. */
  const privateMessageRoutesCtx: PrivateMessageRoutesContext = {
    store: new FilePrivateMessageStore(dataDir),
    personAgentLinks,
    identities,
    taskStore,
    sse,
    boardForAgent: (agentId) => {
      const attached = taskStore
        .listWorkspaces()
        .filter((w) => taskStore.listAttachments(w.id).some((a) => a.agentId === agentId));
      const pick =
        attached.find((w) => w.leadAgentId === agentId) ??
        attached.find((w) => taskStore.hasLiveAttachmentFor(w.id, agentId)) ??
        attached[0];
      return pick?.id ?? null;
    },
    memberReachesAgent,
    requestAddress: (req) => server.requestIP(req)?.address,
    agentTokenKey: agentTokenKeyFor,
    j,
    safeJson,
  };

  /** The board agent token's mint, list and revoke (routes/board-tokens.ts). */
  const boardTokenRoutesCtx: BoardTokenRoutesContext = {
    tokens: boardAgentTokens,
    grants: agentGrantTokens,
    boardExists: (boardId) => taskStore.getWorkspace(boardId) !== undefined,
    ensureAgent: (agentId) => {
      const rec = identities.get(agentId) ?? identities.upsertAgent(agentId);
      return rec !== null && rec.kind === 'agent';
    },
    closeConnections: (memberKey) => {
      collabRooms.recheck();
      return (
        docStore.fanout.closeSocketsForShareMembers((k) => k === memberKey) +
        sse.closeForShareMembers((k) => k === memberKey)
      );
    },
    j,
    safeJson,
    requestAddress: (req) => server.requestIP(req)?.address,
  };
  /** The folders each board's walled lead can write (routes/board-socket-roots.ts). */
  const boardSocketRootsRoutesCtx: BoardSocketRootsRoutesContext = {
    roots: boardSocketRoots,
    boardExists: boardTokenRoutesCtx.boardExists,
    j,
    safeJson,
    requestAddress: boardTokenRoutesCtx.requestAddress,
  };

  /**
   * What the meeting, transcript and calendar routes read instead of this
   * closure's scope. Built once — every collaborator in it is long-lived.
   */
  const meetingCalendarRoutesCtx: MeetingCalendarRoutesContext = {
    docStore,
    taskStore,
    meetingStore,
    meetingRelay,
    recallRelay,
    calendarStore,
    calendarSync,
    attendees,
    calendarBot: opts.calendarBot,
    featuresOff: opts.featuresOff ?? {},
    calendarOauthStates,
    dataDir,
    j,
    isValidDocId,
    fileUnderBoardWorkspace,
  };

  /** What the attached-app routes read — see ./routes/apps.ts. */
  const appRoutesCtx: AppRoutesContext = {
    docStore,
    j,
    safeJson,
    isValidDocId,
    fileUnderBoardWorkspace,
    withReviewUrl,
    widgetDist,
    markdownAppDist,
    browserSentry,
    ownPort: () => server.port ?? port,
    appOutages: new AppOutages({
      leadOf: (workspaceId) => taskStore.getWorkspace(workspaceId)?.leadAgentId,
      send: (workspaceId, agentId, frame) =>
        sse.sendToAgent(`ws~${workspaceId}`, agentId, { ...frame }),
    }),
    agentName: (agentId) => identities.displayNameFor(agentId) ?? undefined,
    frameHost,
    cookieKey,
    appVoiceSeed,
    appStateSeed: (workspaceId, docId, reader) => {
      const viewer = appStateViewer(reader, presenceRoster.owner, () => cryptoId('guest'));
      return {
        socket: appStateSocketPath(workspaceId, docId),
        ...mintAppState(workspaceId, docId, viewer.id, viewer.role),
        viewer,
      };
    },
    appStateFrameGrant: (reader) => appStateFrameGrant(reader, presenceRoster.owner),
  };

  /**
   * What the doc, thread and bind routes read instead of this closure's
   * scope. Built once — every collaborator in it is long-lived.
   */
  const docRoutesCtx: DocRoutesContext = {
    agentSpots,
    onThreadProgress: (threadId, state, author, estimateMinutes) =>
      stallWiring.slowComments.onProgress(threadId, state, author, estimateMinutes),
    leadWritable: (boardId, path) => {
      const c = boardSocketRoots.containedOf(path);
      return c !== null && boardSocketRoots.rootFor(boardId, c.root) !== null;
    },
    boardOfSocket: (req) => boardSockets?.boardOf(req) ?? null,
    boardIsShared,
    docStore,
    taskStore,
    taskProjection,
    webhooks,
    leadPresence,
    readyNudger,
    ...(opts.answerCoverage ? { answerCoverage: opts.answerCoverage } : {}),
    threadRequestDedup,
    threadOpenerProofs,
    sessionAgentOf: (req) =>
      verifiedLocalAgent(req, server.requestIP(req)?.address, agentTokenKeyFor()),
    summarizer,
    dataDir,
    j,
    safeJson,
    ANONYMOUS_ACTOR,
    isValidDocId,
    canonicalDocId,
    backTargetFor,
    resolveWorkspaceForDoc,
    addresseesFor,
    assigneeFor,
    assigneeWarningFor,
    pageOpened,
    withReviewUrl,
    boardIndexForListing,
    boardsForDocIndexed,
    homeForDocIndexed,
    fileUnderBoardWorkspace,
    unlinkFromEveryBoardWorkspace,
    threadUrl,
    fileReviewRequest,
    judgeThreadReview,
    announceThreadReview,
    recordedThreadHold,
    gateThreadDeclaration,
    heldFields,
    rewriteTaskBody,
    parseRevisedRange,
    workspacesOfDoc: shareWorkspacesOf,
    // Declared below; called only per request, after it exists.
    proposeAccess: (input) => accessProposals.propose(input),
    ...(opts.googleMapsKey ? { googleMapsKey: opts.googleMapsKey } : {}),
  };

  // The owner's notice when the master sharing switch goes off
  // (sharing-notice-wiring.ts). Its "Turn back on" answer flips the switch
  // through the route's own path, below.
  const sharingNotice = wireSharingNotice({
    dataDir,
    defaultBoardWorkspaceId,
    isBoardLive,
    ownerNoticeFallbacks,
    taskStore,
    taskProjection,
    judgeReviewItem,
    announceTaskReview,
    anonymousColor: ANONYMOUS_ACTOR.color,
  });
  /** The owner approved the notice's card at the access door. */
  const turnSharingOnFromCard = (by: string): { ok: boolean; error?: string } =>
    sharingNotice.turnOnFromCard(() => {
      const res = applyMasterFlip(
        {
          docStore,
          sse,
          shares,
          sharingGate,
          onSharingFlip: (flip) => void sharingNotice.onFlip(flip),
        },
        {
          enabled: true,
          actor: `owner ${by}`,
          peer: 'the access door',
          reason: 'approved the sharing notice',
          at: Date.now(),
        },
      );
      return res.ok ? { ok: true } : { ok: false, error: res.error };
    });

  // An agent's share call that would let somebody new in files a proposal;
  // only the owner's Approve applies it (share/access-proposals.ts).
  const accessProposals = createAccessProposals({
    taskStore,
    shareLinks,
    shareLinkBaseHost,
    sharingGate,
    turnSharingOnFromCard,
    taskProjection,
    announceTaskReview,
    docStore,
    pageNudges,
  });
  /** The owner's page of who can reach every board (routes/access.ts). */
  const accessRoutesCtx: AccessRoutesContext = {
    view: () =>
      buildAccessView({
        boards: taskStore.listWorkspaces(),
        shareLinks,
        proposals: (ids) => accessProposals.rows(ids),
      }),
    renderPage: () => renderAccessShell(browserSentry, readAppAssetManifest(markdownAppDist)),
    pageHeaders: HTML_SHELL_HEADERS,
    stream: () => openSseStream(sse, ACCESS_CHANNEL),
    sharingOff: () => {
      const open = sharingNotice.openCard();
      const item = open
        ? taskStore.listReviewItems(open.taskId).find((r) => r.id === open.itemId)
        : undefined;
      const review = item?.review as { headline?: unknown; detail?: unknown } | undefined;
      return {
        enabled: sharingGate.isEnabled(),
        ...(open && item && item.answer === undefined && item.access !== undefined
          ? {
              card: {
                path: sharingOffCardPath(open),
                change: item.access,
                headline: typeof review?.headline === 'string' ? review.headline : '',
                detail: typeof review?.detail === 'string' ? review.detail : '',
              },
            }
          : {}),
      };
    },
    j,
  };

  /**
   * What the sign-in, session and share routes read instead of this closure's
   * scope. Built once — every collaborator in it is long-lived.
   */
  const authShareRoutesCtx: AuthShareRoutesContext = {
    personAgentLinks,
    // A rename reaches pages already open within a frame (yjs-protocol.ts).
    onPersonRenamed: (personId, name) => void restampPerson(personId, name),
    docStore,
    sse,
    taskStore,
    shares,
    shareLinks,
    accessProposals,
    shareLinkBaseHost,
    memberReachesAgent,
    collabMemberOf,
    sharingGate,
    requestAddress: (req) => server.requestIP(req)?.address,
    onSharingFlip: (flip) => void sharingNotice.onFlip(flip),
    identities,
    emailCodes,
    sessionRevocations,
    codeSender,
    requireEmailAuth,
    requireSignInToWrite,
    emailCodeSignIn,
    signInAgainPath,
    defaultBoardWorkspaceName: DEFAULT_BOARD_WORKSPACE_NAME,
    // The operator allowlist doubles as the audience a `share_link` with no
    // `allowDomains` admits. Same list, same source; see the field's doc.
    defaultShareAudience: [...proxiedTrustedEmails],
    j,
    safeJson,
    clientKeyFor,
    emailSessionKey,
    widgetTokenKey,
    widgetDoorHosts,
    mayCommentOnBoard,
    isSecureRequest,
    policyFor,
    sessionIdentityFor,
  };

  /**
   * What the task routes read instead of this closure's scope. Built once —
   * every collaborator in it is long-lived — and handed to the handlers with
   * the per-request half (the URL, the visitor, the author) alongside.
   */
  const taskRoutesCtx: TaskRoutesContext = {
    // Carried through only when the caller supplied one: an explicit
    // `undefined` and an absent key read the same to the route, and the route
    // answers 503 for both, but leaving the key out keeps "nothing wired one"
    // legible in a debugger.
    ...(opts.secretWriter ? { secretWriter: opts.secretWriter } : {}),
    ...(permissionGrants ? { permissionGrants } : {}),
    accessProposals,
    ...(opts.answerCoverage ? { answerCoverage: opts.answerCoverage } : {}),
    taskStore,
    taskProjection,
    docStore,
    dispatches,
    dispatchReports,
    agentNotes,
    agentNoteLog,
    // To the board's pages only, and with no words in the frame: Home
    // re-reads its "Not on a task" list, and no agent acts on another
    // agent's turn, so the frame skips every agent's stream.
    announceAgentNote: (workspaceId) => {
      const frame = { event: 'agent.noted', workspaceId };
      sse.broadcastTransient(`ws~${workspaceId}`, frame, { skipAgentStreams: true });
    },
    chatAudit,
    isCoachSession: (workspaceId, agentName) => coachWiring.isCoachSession(workspaceId, agentName),
    coachSessionTurn: (workspaceId, note, cwd) => {
      coachWiring.sessionTurn(workspaceId, note, cwd);
    },
    coachSessionPrompt: (workspaceId, mark, cwd) => {
      coachWiring.sessionPrompt(workspaceId, mark, cwd);
    },
    leadChatMirror: leadChat,
    leadSessionMirror,
    leadModels,
    readyNudger,
    j,
    safeJson,
    ANONYMOUS_ACTOR,
    parseRevisedRange,
    announceTaskReview,
    askBackOnItem,
    boardIndexForListing,
    heldFields,
    holdersClause,
    boardsForDocIndexed,
    externalBaseUrl,
    judgeReviewItem,
    judgeTaskDecision,
    assigneeFor,
    assigneeWarningFor,
    mergedHold,
    parallelismCapView,
    proposeAllowRule,
    regateDecisionWords,
    rewriteTaskBody,
    workspacesOfDoc: shareWorkspacesOf,
  };
  /**
   * The same split for the workspace routes — see ./routes/workspaces.ts.
   * Built once, for the same reason: every collaborator in it is long-lived,
   * and the per-request half travels with each call.
   */
  // Every board load report is judged against the two-second list-paint
  // budget on its way into the log, and a slow one is raised where somebody
  // is watching. Through `captureServerError` rather than a second capture
  // path, so the alarm groups, scrubs and ships exactly like every other
  // server-side event — the sentry-claude-channel plugin is what turns it
  // into a message an agent receives.
  const slowLoadAlarm = new SlowLoadAlarm((message, extra) =>
    captureServerError(new Error(message), extra),
  );
  // This org's Claude spend per day, from the calls' own usage rows
  // (security review L3). Process-wide, because the rows are recorded deep
  // in the meeting pipeline, which holds no server context.
  if (opts.spendAlarmUsd !== undefined) {
    setSpendAlarm(
      new SpendAlarm({ thresholdUsd: opts.spendAlarmUsd, raise: captureServerWarning }),
    );
  }
  // Every page's judged loads, one server-wide log, so the daily health
  // check can read the slowest per page type (`routes/load-reports.ts`).
  const pageLoads = new PageLoadLog(dataDir);
  const loadReportRoutesCtx: LoadReportRoutesContext = {
    pageLoads,
    slowLoadAlarm,
    j,
    safeJson,
    requestAddress: (req) => server.requestIP(req)?.address,
  };
  // The loop watchdog and the register it reads.
  //
  // `SlowLoadAlarm` above judges how long a BOARD took to load, as the browser
  // reports it; this judges whether the server was running anything at all.
  // The 16 September episodes were invisible to the first and would have been
  // one line each to the second, because the requests that came back late were
  // 401s and 404s — nothing about them is slow except the queue they sat in.
  const inflight = new InflightRegistry();
  const loopLag = new LoopLagMonitor({
    thresholdMs: opts.loopBlockThresholdMs ?? undefined,
    inflight: () => inflight.snapshot(),
  });
  const workspaceRoutesCtx: WorkspaceRoutesContext = {
    parkedComments,
    agentConnect: {
      service: agentConnect,
      accessOf: (boardId, person) => personAccessOn(boardId, person),
      j,
    },
    directMessages: {
      store: new FileDirectMessageStore(dataDir),
      // Every active person this board admits, the owner included.
      peopleOn: (boardId) =>
        identities
          .list()
          .filter(
            (rec) =>
              rec.kind === 'person' &&
              rec.status === 'active' &&
              !rec.mergedInto &&
              personAccessOn(boardId, rec) !== null,
          )
          .map((rec) => ({ id: rec.id, name: rec.displayName })),
      leadAgentOf: (personId) => personAgentLinks.leadAgentOf(personId),
      agentName: (agentId) => identities.get(agentId)?.displayName ?? agentId,
      sse,
      j,
      safeJson,
    },
    collabRooms,
    collabCoreSwitch,
    agentSpots,
    personPresence,
    leadBindRoot: (boardId, folderPath) => boardSocketRoots.rootFor(boardId, folderPath),
    leadDiffRepo: (boardId, repo) => {
      const c = boardSocketRoots.containedOf(repo);
      return c && boardSocketRoots.rootsOf(boardId).includes(c.root) ? c.abs : null;
    },
    chatAudit,
    shareLinks,
    accessProposals,
    taskStore,
    taskProjection,
    docStore,
    sse,
    homeBriefs,
    agentWatches,
    voiceRouter,
    voiceLatency,
    spokenRelay,
    spokenTimings,
    leadChat,
    leadChatFiles,
    leadModels,
    leadChatMeetings,
    leadMeetingFeed:
      (opts.meetingLeadFeed ?? meetingLeadFeedEnabled(process.env)) ? leadMeetingFeed : null,
    leadLineHolds: new LeadLineHolds({
      ears: opts.leadHoldEars ?? meetingEars,
      setting: opts.leadHold ?? leadHoldArm(process.env, opts.voiceComplete !== undefined),
      judge: opts.voiceComplete ? thoughtJudge(opts.voiceComplete) : null,
      ...(opts.leadHoldTiming ? { timing: opts.leadHoldTiming } : {}),
    }),
    // What the lead says into a meeting is said in the board reply's voice.
    leadMeetingVoice: spokenEngines.voices[1] ?? spokenEngines.voices[2] ?? null,
    featuresOff: opts.featuresOff ?? {},
    authorizeAgent: (req, agentId, o) =>
      authorizeAgentCaller({
        agentId,
        req,
        address: server.requestIP(req)?.address,
        key: agentTokenKeyFor(),
        requireToken: o?.requireToken ?? requireAgentToken,
      }),
    dataDir,
    clientReleaseRootDir,
    opts,
    j,
    safeJson,
    isValidDocId,
    externalBaseUrl,
    withReviewUrl,
    homePayload,
    reviewItemsFor,
    boardRankOf: leadRanks.boardRankOfRow,
    forYouFor,
    threadSeen,
    mentionTargetsFor: (boardId: string) =>
      mentionTargets(boardId, addresseeRoster, taskStore.getWorkspace(boardId)?.leadAgentId),
    parallelismCapView,
    slowLoadAlarm,
    pageLoads,
    resolveWorkspaceForDoc,
    boardsForDoc,
    fileUnderBoardWorkspace,
    unfileFromDefault,
    workspacesOfDoc: shareWorkspacesOf,
    watchKeyExists,
    keepMovingVerdicts: stallWiring.keepMoving,
    meetingHomeFor,
    mountsBriefFor,
    isConfinedAgent: features.inbox.isConfined,
    attachmentPrivacy,
    docWithheldFrom,
    onBoardPromptsChanged: pageNudges.promptsChanged,
  };

  /** The owner's answer given on Home on another machine — routes/home-answer.ts. */
  const homeAnswerCtx = homeAnswerContext(
    {
      publicKey: opts.homeAnswerPublicKey,
      publicBaseUrl: opts.publicBaseUrl,
      startedAt: opts.homeAnswerStartedAt,
    },
    {
      caller: homeFeedCtx,
      crossReview,
      j,
      recordFor: (origin) => {
        const { ownerEmail } = opts;
        if (!ownerEmail || !isEmailLike(ownerEmail)) return undefined;
        return (item, claims) =>
          recordHomeAnswer(
            {
              docs: docRoutesCtx,
              tasks: taskRoutesCtx,
              owner: () => identities.get(emailIdentityId(ownerEmail)) ?? null,
              board: (id) => taskStore.getWorkspace(id),
              prewarm: (docId) => docStore.prewarmHydration(docId),
              origin,
            },
            item,
            claims,
          );
      },
    },
  );

  /**
   * The front door: everything every request passes through, whatever
   * address it named.
   *
   * Lifted out of the `fetch` option so the `routes` table below and the
   * fallback can be the SAME handler. A route in the table and a route that
   * falls through therefore cannot diverge: both run this, and this runs the
   * ordered chain in `route()` unchanged. The table decides nothing about
   * dispatch on purpose — see `route-table.ts` for why the chain, not
   * Bun’s specificity matching, still orders the eight adjacencies whose
   * comments call them load-bearing.
   */
  // Loopback TCP from a user the machine does not name (a project machine's
  // lead, backup upload or builder) is answered here, before any check that
  // trusts a loopback peer reads it.
  const refuseLoopbackUid = loopbackUidDoor(
    { allowed: opts.loopbackAllowedUids ?? [], edge: opts.loopbackEdgeUids ?? [] },
    opts.peerUid,
  );

  // A confined agent (the inbox reader) reaches its few tools and routes, and
  // nothing else here: refused by default, before any route is looked up.
  const refuseConfined = confinedAgentDoor({
    isConfined: features.inbox.isConfined,
    agentOfToken: (bearer) => verifyAgentToken(bearer, agentTokenKeyFor())?.agentId ?? null,
    agentOfBoardToken: (bearer, viaEdge) =>
      (bearer.startsWith('at3.')
        ? agentGrantTokens.verify(bearer, viaEdge ? 'edge' : 'loopback')
        : boardAgentTokens.verify(bearer)
      )?.agentId ?? null,
    agentOfSession: (sid) => {
      const identity = connectorHost.sessionIdentity(sid);
      return identity?.shared ? undefined : identity?.author.id;
    },
    log: (line) => console.warn(line),
  });

  /** The device and location a browser request's analytics rows carry, in
   *  scope for exactly as long as the request is (event-origin.ts). */
  function handleWithOrigin(req: Request): Promise<Response | undefined> {
    const refusedCaller = refuseLoopbackUid(
      server.requestIP(req),
      server.port ?? 0,
      req.headers.has('cf-ray'),
    );
    if (refusedCaller) return Promise.resolve(j(403, { error: refusedCaller }));
    const origin = originOfHeaders(req.headers, isBrowserRequest(req.headers));
    // Registered HERE rather than inside `handleRequest`, which has several
    // early returns. This wrapper is the one
    // place every request passes through exactly once — the route table and
    // the fallback both call it — so one `finally` cannot leak an entry, not
    // even for an upgrade that answers `undefined`.
    const settled = inflight.enter(req);
    const confined = refuseConfined(req);
    const answer = confined
      ? () => confined.then((refusal) => refusal ?? handleRequest(req))
      : () => handleRequest(req);
    return withEventOrigin(origin, answer).finally(settled);
  }

  // The router every request runs — see routes/hono-app.ts. Built
  // last, from every route family's context above; it reads nothing per
  // request but the request.
  const handleRequest = createHonoApp({
    docStore,
    applyCors,
    refreshSession,
    slowRequestMs,
    policyFor,
    isValidDocId,
    j,
    requestAddress: (req) => server.requestIP(req)?.address,
    honoOpenFront: createHonoFront<HonoOpenAppEnv>(
      honoOpenFamilies({
        homeFeedCtx,
        homeAnswerCtx,
        boardImportCtx,
        githubHubCtx,
        gitProxyLinkCtx,
        agentConnectRedeemCtx: {
          service: agentConnect,
          codes: connectCodes,
          boardName: (boardId) => taskStore.getWorkspace(boardId)?.name ?? null,
          personName: (personId) => {
            const person = identities.get(personId);
            return person ? firstNameOf(person) : null;
          },
          requestOrigin: (req) => policyFor(req).requestOrigin,
          j,
        },
      }),
      { upgrades: 'enter' },
    ),
    admit: opts.observeAdmission ? observedAdmit(admit, opts.observeAdmission) : admit,
    localOnlyGate,
    attributeRequest,
    requireSignInToWrite,
    freshSignInGate: (req, pathname, admitted, widgetIdentity) =>
      refuseStaleSignIn(
        req,
        pathname,
        personProofOf(admitted, sessionIdentityFor(req), sessionSignedInAtFor(req), widgetIdentity),
        {
          shares,
          now: Date.now(),
          raisesAccess: (ws, match, role) => shareLinks.raisesAccess(ws, match, role),
        },
      ),
    honoFront: createHonoFront([
      ...honoFamilies({
        authShareRoutesCtx,
        opsRoutesCtx,
        mountRoutesCtx,
        inboxRoutes: features.inboxRoutes,
        brokerRoutes: features.brokerRoutes,
        promptRoutesCtx,
        reviewQueueRoutesCtx,
        homeRemoteItemsCtx: { remotes: homeRemotes, j },
        voicePageRoutesCtx,
        voiceApiRoutesCtx,
        accessRoutesCtx,
        coachRoutesCtx,
        voiceAgentLlmRoutesCtx,
        recallWebhookRoutesCtx,
        mcpConnectorCtx: {
          host: connectorHost,
          j,
          requestAddress: (req) => server.requestIP(req)?.address,
          agentTokenKey: agentTokenKeyFor,
          // Forward reference: the board sockets are opened below.
          boardOfSocket: (req) => boardSockets?.boardOf(req) ?? null,
          presentBoardToken: (tokenId, bearer) => presentedBoardTokens.set(tokenId, bearer),
          boardAgentLive: (bearer, boardId, viaTunnel) => {
            const grant = bearer.startsWith('at3.')
              ? agentGrantTokens.verify(bearer, viaTunnel ? 'edge' : 'loopback')
              : boardAgentTokens.verify(bearer);
            return (
              grant?.boardId === boardId &&
              sharingGate.isBoardOpen(boardId) &&
              (!viaTunnel || sharingGate.isEnabled())
            );
          },
        },
        agentIdentityRoutesCtx,
        boardTokenRoutesCtx,
        boardSocketRootsRoutesCtx,
        repoRoutesCtx,
        loadReportRoutesCtx,
        landingStreamCtx: { sse, j },
        voiceLatencyCtx: {
          voiceLatency,
          j,
          requestAddress: (req) => server.requestIP(req)?.address,
        },
        privateMessageRoutesCtx,
        requireSignInToWrite,
        policyFor,
      }),
      ...(opts.honoFamilies ?? []),
    ]),
    serveUpgradeAndStreamRoutes,
    workspacesOfMember,
    honoBoardFront: createHonoFront<HonoBoardAppEnv>(
      [
        ...honoBoardFamilies({
          docRoutesCtx,
          appRoutesCtx,
          workspaceRoutesCtx,
          taskRoutesCtx,
          chatAuditRoutesCtx,
          boardAgentNotesRoutesCtx,
          libraryRoutesCtx,
          docMoveRoutesCtx,
          handleArchiveRoutes,
          reviewFileRoutesCtx,
          meetingCalendarRoutesCtx,
          workspaceRecord: (id) => taskStore.getWorkspace(id),
          workspacesOfMember,
          j,
          requireSignInToWrite,
          policyFor,
        }),
        ...honoTailFamilies({
          featureRoutes: features.routes,
          serveShellRoutes,
          requireSignInToWrite,
          policyFor,
          boardLinkRoutesCtx: {
            workspacesOfMember,
            findReviewItem: (id) => taskStore.findReviewItem(id),
            parseThreadReviewItemId,
            docPagePath: (docId, workspaceId) => {
              const meta = docStore.peekMeta(docId);
              const url = meta ? withReviewUrl(meta, workspaceId).reviewUrl : undefined;
              if (!url) return undefined;
              const u = new URL(url);
              return `${u.pathname}${u.search}`;
            },
            // The docs listing's own reading of "on this board" (`routes/docs.ts`).
            linkCandidates: (workspaceId) => {
              const index = boardIndexForListing();
              return docStore
                .list()
                .filter(
                  (m) =>
                    m.workspaceId === workspaceId || boardsForDocIndexed(index, m).has(workspaceId),
                )
                .map(linkCandidateOf);
            },
          },
        }),
      ],
      { upgrades: 'enter' },
    ),
  });

  const server = Bun.serve<UpgradeData>({
    port,
    // Unset means Bun's own default (every interface) — unchanged for every
    // caller but `scripts/staging.ts`, which is the only one that passes a
    // value. See `ServerOptions.hostname` above for why.
    ...(hostname ? { hostname } : {}),
    // Explicit because the DEFAULT is what broke the event streams: Bun's is
    // 10 seconds, the SSE keepalive ran on 20, and so every stream idled out
    // before its own guard could write. Paired with `SSE_KEEPALIVE_MS` and
    // asserted against it in `sse-keepalive.test.ts` — the two numbers only
    // mean anything together. Bun throws above 255.
    //
    // This governs HTTP connections. Websockets take `websocket.idleTimeout`
    // (default 120s) and Bun pings them itself, which is why the `/y/*`
    // editing sockets were never affected — measured idle-surviving 30s on
    // the unfixed build, while SSE died at 9.7s.
    idleTimeout: opts.httpIdleTimeoutSec ?? HTTP_IDLE_TIMEOUT_SEC,
    // `server` is gone from this signature and from `route`'s: the three
    // websocket upgrades were the only things in the route table that read
    // it, and they now reach it through the narrowed forward reference the
    // upgrade-stream factory holds. Bun still passes it; nothing here wants
    // it.
    // ── The route table ── see route-table.ts.
    //
    // Every front-door path pattern this server answers, each registered
    // through `gated(...)` naming the gate it sits behind. Mounting it here
    // is what makes it a runtime value rather than a document: the drift
    // test reads the same object Bun dispatches on, so a pattern that leaves
    // the table leaves the server’s own registry with it.
    //
    // Every entry’s handler IS `handleRequest`, and an address the table
    // does not name reaches the same function through `fetch` below. That is
    // deliberate: Bun matches by specificity, and this router’s order is
    // behaviour in eight documented places (the Recall status webhook above
    // the `/recall/` upgrade, meetings above the doc catch-all, and the rest
    // named in `route-table.ts`). Handing dispatch to a matcher that does not
    // know those adjacencies would change what a request is answered by.
    routes: routesForServer(ROUTE_TABLE, handleWithOrigin),
    async fetch(req) {
      return handleWithOrigin(req);
    },
    // ── Socket handlers ── see socket-handlers.ts. A19 decided the socket
    // may open and what is stamped on it; this is what Bun calls for the
    // life of that connection. `close` is synchronous on purpose — the
    // drain in `stop` below fires it inside `server.stop(true)`, while the
    // stores its writes land in are still up.
    websocket: socketHandlers,
  });

  // One socket per live board (board-sockets.ts), only when asked for:
  // bin.ts passes the folder when `--board-socket-dir`, `CW_BOARD_SOCKET_DIR`
  // or `CW_BOARD_SOCKETS=1` says so (server-config.ts). Kept in step with the boards as they are made, archived and deleted.
  const boardSockets = opts.boardSocketDir
    ? openBoardSockets({
        dir: opts.boardSocketDir,
        handle: handleWithOrigin,
        j,
        // Shared only with a group to share it with: never with every user.
        ...(opts.boardSocketShared && opts.boardSocketGroup !== undefined
          ? { shared: { board: opts.boardSocketShared, gid: opts.boardSocketGroup } }
          : {}),
      })
    : null;
  const syncBoardSockets = () =>
    boardSockets?.sync(
      taskStore
        .listWorkspaces()
        .filter((w) => w.retiredAt === undefined)
        .map((w) => w.id),
    );
  syncBoardSockets();
  const unwatchBoardList = taskStore.onWorkspaceListChanged(syncBoardSockets);

  // The port is bound. Stamped HERE rather than at the top of `createServer`
  // because `Bun.serve` THROWS on a taken port and `bin.ts` retries on
  // another — a server that never reached this line is one no request can
  // reach either, and `liveness.ok` has to say so.
  boundAt = Date.now();

  // Every agent the previous process was hosting is subscribed again HERE:
  // after the port is bound (so a server that loses the port race and is
  // thrown away subscribes nobody) and before this function returns, so no
  // request — and no broadcast a request causes — can run first. Each
  // subscription registers on the bus synchronously; see
  // connector/session-factory.ts. What the snapshot holds: connector/snapshot.ts.
  connectorHost.restore(loadConnectorSnapshot(dataDir));

  // The effort re-scoring pass starts HERE, after the port is bound, not
  // where it is defined. `createServer` THROWS when the port is taken, and
  // `bin.ts` answers by constructing a whole new server on the next port —
  // so a pass kicked off during construction runs once for every attempt,
  // from stores belonging to servers nobody kept, all writing the same data
  // directory. Observed on a dev box where 8788 was already held: two passes
  // over the same 99 rows, and the abandoned one still calling the API.
  // Reaching this line is what makes a server real.
  void rescoreStaleEffortEstimates();
  // Bound, so the remote streams open for the server that was kept.
  homeRemotes?.start();
  // The old clock titles are renamed here for the same reason: once, by the
  // server that was kept, never blocking the boot it follows.
  void retitleClockTitlesAtBoot(docStore, opts.meetingNotes?.titleNamer ?? null);

  // Hang up what a lapsed grant still holds open, every minute
  // (share-sweep.ts).
  const { sweepDeadShares, shareSweep } = startShareSweep({
    collabRooms,
    docStore,
    sse,
    shares,
    boardWidgetGrantFor,
    agentGrantTokens,
    collabMemberOf,
  });

  // Armed here rather than in bin.ts, because the wake is a property of a
  // running board and not of the production deployment — a staging server
  // or an embedded one should behave the same way. `start` unrefs its own
  // timer, so this can never keep a process alive.
  readyNudger.start();
  stallNudger.start();
  taskScheduler.start(opts.schedulerTickMs ?? undefined);
  doneArchiver.start(opts.doneArchive?.tickMs);
  // Home's first read after a boot finds its threads already decoded
  // (`cold-threads-cache.ts`); every later one does anyway, while nothing changed.
  const homeWarmMs = opts.homeWarmMs === undefined ? 15_000 : opts.homeWarmMs;
  const homeWarm =
    homeWarmMs === null
      ? null
      : setTimeout(() => {
          crossReview
            .warm()
            // Saved as soon as it is full, so a start after a crash finds it too.
            .then(() => docStore.saveColdThreads())
            .catch((err: unknown) => console.error('[home] warm failed:', err));
        }, homeWarmMs);
  homeWarm?.unref?.();

  // The loop watchdog. Armed with every other running-board timer and for the
  // same reason: a staging server wedges exactly like prod does, and the whole
  // value of this line is being in the log the incident is read from. `start`
  // unrefs, so it cannot hold a process open.
  loopLag.start();

  // Done-when lines already marked for the owner get their review items
  // (boot-passes.ts); judged without awaiting.
  syncOwnerItemsAtBoot({ taskStore, judgeReviewItem, announceTaskReview });

  // Rows still carrying the removed `parked` state move onto triage
  // (boot-passes.ts). Fired without awaiting; the handle exposes the promise.
  const parkMigration = startParkMigration({ taskStore, taskProjection, docStore });

  return {
    connector: connectorHost,
    port: server.port ?? port,
    docStore,
    tasks: taskStore,
    projection: taskProjection,
    agentWatches,
    chatAudit,
    identities,
    dispatches,
    dispatchReports,
    folderWatches,
    shares,
    shareLinks,
    collabRooms,
    sweepDeadShares,
    collabCore: { switch: collabCoreSwitch, path: collabCorePath },
    docHistory,
    appVoice: { mint: mintAppVoice },
    appState: { mint: mintAppState },
    boardTokens: { mintHeld: (agentId, boardId) => boardAgentTokens.mintHeld(agentId, boardId) },
    // Exactly what the interval does, exposed for the same reason
    // `sweepDeadShares` is: a test drives the real thing rather than a
    // re-implementation of it.
    // The startup pass that moved rows off the removed `parked` state, so a
    // test can await the real thing instead of racing it.
    parkMigration,
    nudgeReadyWork: () => readyNudger.tick(),
    // Same contract as `nudgeReadyWork`: a test drives the real loop rather
    // than a re-implementation of what it is believed to do.
    nudgeStalls: () => stallNudger.tick(),
    nudgeStallsTimed: () => stallNudger.timedTick(),
    // Same contract again: a test drives the real scheduler pass and reads
    // back what it fired, rather than re-implementing the loop.
    runScheduler: () => taskScheduler.tick(),
    archiveDoneTasks: () => doneArchiver.tick(),
    readyNudgeTally: () => readyNudger.tally(),
    sharingGate,
    webhookLog,
    stop: async () => {
      clearInterval(shareSweep);
      // Release before anything else can fail: a lock left behind by a clean
      // shutdown would make the next repair refuse for no reason. It is
      // reclaimed as stale on a crash either way, but only after a pid check
      // somebody has to trust.
      releaseActivityLock(activityLock);
      // Before anything else that tears state down: a tick mid-shutdown
      // would read a store that is being flushed and wake a lead about a
      // server that is going away.
      readyNudger.stop();
      stallNudger.stop();
      if (homeWarm) clearTimeout(homeWarm);
      // `unref` keeps the monitor from holding the process open; it does NOT
      // stop the interval firing. The server suite builds many servers in one
      // process, so a closed server that kept ticking would hold a closure
      // onto its dead registry and write `[loop]` lines into unrelated tests'
      // output for the rest of the run.
      loopLag.stop();
      const signInClosed = boardSignIn?.close();
      taskScheduler.stop();
      doneArchiver.stop();
      features.stop();
      landingChanges.dispose();
      homeRemotes?.dispose();
      pageNudges.dispose();
      unwatchStreams();
      folderWatches.dispose();
      coachWiring.stop();
      leadPresence.stop();
      homeLeadWatch.stop();
      // The boot re-scoring pass runs for as long as there are stale rows, so
      // a short-lived server (every test) can still be mid-loop here. Setting
      // the flag is enough: the loop checks it either side of each call, so
      // it stops before the next write rather than being torn out mid-write.
      stopEffortRescore();
      // Close the worktree watchers with the loop that read them; the
      // persisted dispatch set survives for the next process to re-arm.
      dispatches.stop();
      uptimeMonitor.stop();
      // The sockets come down HERE, not at the end. `stop(true)` force-closes
      // every open connection instead of leaving keep-alive HTTP and
      // websockets to drain — without it each server this process ever
      // started keeps its sockets to the grave (measured 2026-08-30: +733
      // kernel PCBs per server-suite run, and a machine-wide ENOBUFS at the
      // end of a night of them).
      //
      // Force-closing fires every `close(ws)` handler SYNCHRONOUSLY inside
      // this call, and those handlers write: a meeting's flushes its last
      // sentence into the doc. So they have to run while the subsystems
      // below are still live — after `docStore.flush()` that write would have
      // nowhere left to land.
      server.stop(true);
      unwatchBoardList();
      removeLeadBindGuard();
      boardSockets?.stop();
      // Who the connector was hosting, for the next process to subscribe
      // before its first request; then its subscriptions come down with the
      // sockets that carried them.
      try {
        saveConnectorSnapshot(dataDir, connectorHost.snapshot());
      } catch (err) {
        console.error('[connector] could not save the identity snapshot:', err);
      }
      connectorHost.stop();
      // AFTER the sockets, never before: the force-close above fired every
      // stream's close handler synchronously, and each one arms a held
      // departure. Stopping earlier would leave exactly those timers behind
      // to outlive the bus they were going to broadcast on.
      stallWiring.stopListeningAnnouncer();
      // Close the books on any live meeting, so a restart never finds a doc
      // marked as recording by a socket that died with the process. Awaited
      // because the close handlers above start their teardowns async, and
      // their notes belong in the docs this flushes next.
      crossReview.dispose();
      offStaleComment();
      offStaleOrphan();
      leadRanks.stop();
      // The microphone relay, voice feedback and the bots, in that order —
      // see meeting-wiring.ts.
      await meetings.dispose();
      // Flush pending body snapshots into the store BEFORE the store's own
      // flush, so the last keystrokes in a task body reach the sidecar.
      taskProjection.stop();
      // Flush pending sidecar writes so a clean shutdown never loses board
      // state that was still inside the debounce window.
      taskStore.stop();
      // Same contract for the docs themselves: run the docs' pending 200ms
      // .ydoc saves and ~800ms bound-file write-backs. SIGTERM reaches here
      // via bin.ts, and before this call it lost exactly as much just-typed
      // content as SIGKILL (measured 0/100 kept on a burst killed 103ms
      // after the last keystroke, on both signals).
      // Stop the sweeps BEFORE flushing: an eviction landing mid-flush would
      // drop a doc the flush is about to write.
      docStore.stop();
      docStore.flush();
      // After the flush, so no entry names a state the flush then replaced.
      docStore.saveColdThreads();
      // Hand the next process each channel's final event id. Without it every
      // subscriber's cursor is unrecognisable after the restart and every
      // stream opens with a `replay.gap` that has nothing behind it.
      saveReplayMarks(dataDir, sse.marks());
      // Last, and awaited: the sign-in's migration may still be running on
      // the user list, and a caller that removes the data dir once `stop`
      // resolves would delete the file under it.
      await signInClosed;
    },
  };
}

function isValidDocId(s: string): boolean {
  // Allow a reasonable set of URL-safe chars. Disallow leading dot so IDs
  // can't masquerade as hidden files on disk. Length cap protects the
  // filename from being pathological. `~` is permitted because workspace
  // member docIds encode the relPath's `/` separators as `~`
  // (`${workspaceId}:${relPath.replaceAll('/', '~')}` in doc-store.ts), so any
  // file in a subdirectory of a bound folder needs `~` to be reachable via
  // the /api/docs/:docId routes. `~` is RFC 3986 unreserved (URL-safe) and a
  // valid filename char, matching the .ydoc-on-disk naming.
  if (!s || s.startsWith('.')) return false;
  return /^[a-zA-Z0-9_.:~\-]{1,100}$/.test(s);
}

function j(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    // CORS is added by the per-request wrapper in createServer, which knows
    // the Origin. This used to stamp a wildcard `*` origin on every reply.
    headers: { 'content-type': 'application/json' },
  });
}

// The canonical embed loads the widget bundle from this server but runs the
// host page on a different origin (e.g. an Astro dev server on a different
// port). Every REST call from the widget is therefore cross-origin and needs
// CORS. The widget posts comments without credentials (auth is via the
// request body's `author` field, not cookies), so `*` is safe and avoids
// the per-request-Origin echo dance.
async function safeJson(req: Request): Promise<Record<string, unknown> | null> {
  try {
    return (await req.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Admission that also tells `observeAdmission` each verdict (tests only). */
function observedAdmit(
  admit: RequestAdmission['admit'],
  observe: (pathname: string, admitted: boolean) => void,
): RequestAdmission['admit'] {
  return async (req, o) => {
    const gate = await admit(req, o);
    observe(o.pathname, gate.admitted);
    return gate;
  };
}
