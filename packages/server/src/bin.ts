#!/usr/bin/env bun
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readDiscovery } from '@claude-workspaces/core/discovery-file';
import { discoveryDir } from '@claude-workspaces/core/machine-paths';
import { parseImportBoards } from '../../../infra/project-machine/board-import-store.ts';
import { startTestGoogle, testSignInOptions } from './auth/test-signin.ts';
import { MISSING_DATA_DIR, dataDirFromArgs } from './data-dir.ts';
import { enableDatalessMaterialization } from './dataless-policy.ts';
import { confirmDeployBoot, deployLogPath } from './deploy-log.ts';
import { shutdownExitCode } from './deploy-restart.ts';
import { resolveServerGit } from './git-binary.ts';
import { resolveGoogleMapsKey } from './google-maps-key.ts';
import { heldDrives } from './held-drives.ts';
import { homeRemotesFromEnv } from './home-remotes.ts';
import { cacheDiscoveryReads } from './liveness.ts';
import { installLogSquelch } from './log-squelch.ts';
import { startMachineBurnTimer } from './machine-burn-timer.ts';
import * as bind from './port-bind.ts';
import { lanHostnames, tailscaleHost } from './public-host.ts';
import { reservedPortError } from './reserved-ports.ts';
import { storeSecret } from './secret-store.ts';
import { captureServerError, flushServerSentry, initServerSentry } from './sentry.ts';
import { resolveServerConfig } from './server-config.ts';
import { createServerDeps } from './server-deps.ts';
import {
  markFirstClientSocket,
  markServerServing,
  markServerShutdown,
  recordThisServerStart,
  serverStartsPath,
} from './server-starts.ts';
import { createServer } from './server.ts';
import { defaultUserSettingsPath } from './settings-allow-file.ts';

// Before anything else, because it only governs opens that come after it and
// the first bound-file read is not far behind. Under launchd the default is
// off, so without this a doc bound to an online-only cloud file gets EDEADLK
// instead of its contents. See dataless-policy.ts for why that is now the
// preferred trade.
await enableDatalessMaterialization();

// Every Xcode shim (`/usr/bin/git` among them) picks its binary from a
// per-user cache in the temporary folder, which a lead under this user can
// write. With this set, every child the server starts skips that cache.
// See docs/architecture/lead-tree-containment.md "The git binary".
process.env.xcrun_nocache = '1';
// Not awaited: until it answers, `git` is started by name as before.
void resolveServerGit();

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..', '..');

const args = process.argv.slice(2);
function arg(name: string, fallback?: string): string | undefined {
  const idx = args.indexOf(`--${name}`);
  if (idx >= 0) return args[idx + 1] ?? fallback;
  const eq = args.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(`--${name}=`.length);
  return fallback;
}

// Every start leaves a record, so the daily health check can count the ones
// no deploy, watchdog or reboot explains. Written first — before the config
// resolves, before the port — because a boot that dies early is exactly the
// one to count. A start naming no data dir refuses first (data-dir.ts).
const startDataDir = dataDirFromArgs(process.env, arg);
if (!startDataDir) {
  console.error(`[feedback] ${MISSING_DATA_DIR}`);
  process.exit(2);
}
const thisStart = recordThisServerStart(startDataDir);

const cfg = resolveServerConfig({ env: process.env, repoRoot, arg });
// Home across servers: the remotes this Mac pulls from, and the service
// token a Home elsewhere pulls this server with (home-remotes.ts,
// routes/home-feed.ts). Either unset turns that half off.
const homeRemotesConfig = homeRemotesFromEnv(process.env);
const homeFeedClientId = process.env.CW_HOME_FEED_CLIENT_ID?.trim() || undefined;
// The public key an answer given on that Home is signed for (routes/home-answer.ts).
const homeAnswerPublicKey = process.env.CW_HOME_ANSWER_PUBLIC_KEY?.trim() || undefined;
// A browser key, restricted by Google to the board's site; sent only to a doc
// that draws a Google map (routes/doc-map-key.ts). From CW_GOOGLE_MAPS_KEY, or
// the file infra/gcp-maps writes (google-maps-key.ts).
const googleMapsKey = resolveGoogleMapsKey();
// A project machine's pushed-board import (routes/board-import.ts); unset off one.
const boardImportDir = process.env.CW_BOARD_IMPORT_DIR?.trim() || undefined;
const boardImportClientId = process.env.CW_BOARD_IMPORT_CLIENT_ID?.trim() || undefined;
const {
  requestedPort,
  hostname,
  dataDir,
  widgetDist,
  markdownAppDist,
  demosDir,
  publicBaseUrlOverride,
  clientReleaseRootDir,
  sentryDsn,
  sentryServerDsn,
  sentryEnvironment,
  releaseSourceRef,
  allowedOrigins,
  sharingEnvLocked,
  requireEmailAuth,
  requireSignInToWrite,
  requireAgentToken,
  boardSocketDir,
  boardSocketShared,
  boardSocketGroup,
  feedbackBoard,
  accessOnlyBrowserHosts,
  loopbackSkipsAccess,
  loopbackAllowedUids,
  loopbackEdgeUids,
  spendAlarmUsd,
  emailCodeSignIn,
  ownerEmail,
  seedBoard,
  trustedHosts,
  cfAccess,
  signIn,
  testSignIn,
  accessTunnelHosts,
  accessTunnelReady,
  proxiedTrustedHosts,
  proxiedTrustedEmails,
  proxiedTrustedReady,
  frameOrigin,
  frameBoardHosts,
  shareLinkHosts,
  cfAccessShareAud,
  shareLinkReady,
  recallCallbackHost,
  meetingBotWebhookSecret,
  pluginRefreshIntervalMs,
  machineBurnIntervalMs,
  authGlobalStartsPerHour,
  authPeerStartsPerHour,
  readyNudgeIdleMs,
  stallNudgeQuietMs,
  checkInMs,
  stallBuilderSilentMultiplier,
  stallNudgeRepeatMs,
  heldReviewItemMs,
  stallEscalateMs,
  keepMovingCadenceMs,
} = cfg;

if (sentryServerDsn) {
  await initServerSentry({
    dsn: sentryServerDsn,
    release: releaseSourceRef,
    environment: sentryEnvironment,
  });
  // A crash Sentry never gets to see is the exact failure mode this exists
  // to fix — so these two catch what a request-scoped span cannot: an error
  // that isn't inside any one request. Capture, THEN preserve Bun's default
  // behavior (log + exit non-zero) rather than silently swallowing it.
  process.on('uncaughtException', (err) => {
    captureServerError(err, { phase: 'uncaughtException' });
    console.error('[feedback] uncaught exception', err);
    void flushServerSentry().finally(() => process.exit(1));
  });
  process.on('unhandledRejection', (reason) => {
    captureServerError(reason instanceof Error ? reason : new Error(String(reason)), {
      phase: 'unhandledRejection',
    });
    console.error('[feedback] unhandled rejection', reason);
    // Registering ANY listener here overrides Bun's own default handling
    // (log + crash) — without this exit, an unhandled rejection would go
    // from fatal to merely logged the moment Sentry is configured, leaving
    // the process alive in whatever state produced the rejection. Match the
    // uncaughtException handler above so enabling Sentry never changes
    // whether the process survives an otherwise-fatal error, only whether
    // it gets seen before exiting.
    void flushServerSentry().finally(() => process.exit(1));
  });
}

// Declared before the deps: the deployer asks this server's DocStore which
// bound documents are mid-edit, and the server is constructed below.
let handle: ReturnType<typeof createServer> | null = null;

const deps = createServerDeps(cfg, {
  deployEnabled: args.includes('--deploy'),
  busyDocs: () => handle?.docStore.bindings.pendingFileWrites(repoRoot) ?? [],
});
const {
  share,
  promptStore,
  summarizer,
  codeSenderChoice,
  voiceComplete,
  voiceFeedbackTidy,
  reviewJudge,
  answerCoverage,
  effortEstimator,
  transcription,
  spokenReply,
  meetingBot,
  calendarBot,
  ownerCalendar,
  notesComposer,
  meetingJudges: judges,
  coachSummarizer,
  pluginRefresher,
  deployer,
  gitPushCredential,
} = deps;

// A ceiling on what a hot error loop can cost this process's log.
//
// launchd owns ~/Library/Logs/…err.log and /etc/newsyslog.d is not ours to
// edit, so the bound has to be in-process. Installed HERE rather than in
// createServer: patching a global console is the prerogative of the program
// that owns the log, and every test that imports the server would otherwise
// inherit it. Installed BEFORE createServer because hydrate — the loop that
// put 357 MB in the file on 2026-08-29 — runs inside it.
//
// It also goes before the bind wait below, so that a server waiting hours for
// an occupied port cannot spend the log on its own backoff lines either.
const logSquelch = installLogSquelch();

// No start moves off its port (port-bind.ts says why). A busy port refuses a
// dev or staging start. PROD (`--no-port-walk`, passed by scripts/serve.ts
// under launchd) waits for it in place, with backoff: the port is the
// contract peers, the discovery file, the tunnel and the watchdog all name,
// and an exit would put launchd into a relaunch loop.
//
// Only EADDRINUSE is a statement about the PORT. A host that has run out of
// network buffers (ENOBUFS) or lost its interface (EADDRNOTAVAIL) answers the
// same for every port — see packages/server/src/port-bind.ts.
const waitsForPort = bind.waitsForItsPort(args);

// The reserved-port refusal applies wherever the start does not wait: prod is
// the one caller that passes `--no-port-walk` (`scripts/serve.ts`, `--deploy`
// mode), and prod is the one process actually entitled to 8787 — the same
// flag that says "the port is a fixed contract, do not move off it" is what
// tells this apart from a dev/staging start that landed on someone else's
// port by accident. See reserved-ports.ts for the outage this prevents.
if (!waitsForPort) {
  const err = reservedPortError(requestedPort);
  if (err) {
    console.error(`[feedback] ${err}`);
    process.exit(2);
  }
}

const permissionSettingsPath =
  process.env.CW_PERMISSION_SETTINGS_PATH?.trim() ||
  (waitsForPort ? defaultUserSettingsPath(process.env) : undefined);

const sleep = (ms: number): Promise<void> =>
  new Promise((r) => {
    setTimeout(r, ms);
  });

// PROD: wait for the port with a CHEAP socket probe, before `createServer` is
// ever called. This ordering is the requirement, not an optimisation:
// `createServer` hydrates every persisted document and re-arms every markdown
// file watcher before it attempts its bind, so retrying `createServer`
// against a busy port costs a full 5,622-document hydration (and leaks the
// activity-writer lock) per attempt. Retrying the probe costs two syscalls.
if (waitsForPort) {
  await bind.acquirePort({
    port: requestedPort,
    probe: bind.probeLocalPort,
    sleep,
    log: (m) => console.warn(m.replace('[supervisor]', '[feedback]')),
  });
}

// Dev and staging: refuse a busy port before `createServer` hydrates.
if (
  !waitsForPort &&
  requestedPort !== 0 &&
  (await bind.probeLocalPort(requestedPort)) === 'in-use'
) {
  console.error(`[feedback] ${bind.portTakenMessage(requestedPort)}`);
  process.exit(2);
}

// The local test sign-in replaces the operator lists (`CW_SIGNIN` is refused
// beside it): Alice and Bob through a fake Google on loopback.
const testGoogle = testSignIn ? startTestGoogle(testSignIn) : null;
const testOpts =
  testSignIn && testGoogle ? testSignInOptions(testSignIn, testGoogle.endpoints) : null;
let port = requestedPort;
while (!handle) {
  try {
    handle = createServer({
      port,
      // The reconnect end of the restart gap `starts:report` prints.
      onFirstClientSocket: (at) => markFirstClientSocket(serverStartsPath(dataDir), thisStart, at),
      ...(hostname ? { hostname } : {}),
      dataDir,
      widgetDistDir: widgetDist,
      markdownAppDistDir: markdownAppDist,
      clientReleaseRootDir,
      demosDir,
      trustedHosts,
      accessTunnelHosts: accessTunnelReady ? accessTunnelHosts : [],
      proxiedTrustedHosts: proxiedTrustedReady ? proxiedTrustedHosts : [],
      ...(recallCallbackHost ? { recallCallbackHost } : {}),
      ...(calendarBot ? { calendarBot } : {}),
      ...(ownerCalendar ? { ownerCalendar } : {}),
      proxiedTrustedEmails,
      ...(testOpts ?? {}),
      ...(homeRemotesConfig ? { homeRemotes: { config: homeRemotesConfig } } : {}),
      ...(homeFeedClientId ? { homeFeedClientId } : {}),
      ...(homeAnswerPublicKey ? { homeAnswerPublicKey } : {}),
      ...(googleMapsKey ? { googleMapsKey } : {}),
      ...(boardImportDir
        ? {
            boardImport: {
              dir: boardImportDir,
              boards: parseImportBoards(process.env.CW_BOARD_IMPORT_BOARDS),
              ...(boardImportClientId ? { clientId: boardImportClientId } : {}),
            },
          }
        : {}),
      ...(frameOrigin ? { frameOrigin } : {}),
      ...(frameBoardHosts ? { frameBoardHosts } : {}),
      allowedOrigins,
      publicBaseUrl: publicBaseUrlOverride,
      sharingEnvLocked,
      requireEmailAuth,
      requireSignInToWrite,
      requireAgentToken,
      ...(boardSocketDir ? { boardSocketDir } : {}),
      ...(boardSocketShared ? { boardSocketShared } : {}),
      ...(boardSocketGroup !== undefined ? { boardSocketGroup } : {}),
      ...(feedbackBoard ? { feedbackBoard } : {}),
      accessOnlyBrowserHosts,
      loopbackSkipsAccess,
      loopbackAllowedUids,
      loopbackEdgeUids,
      ...(spendAlarmUsd !== undefined ? { spendAlarmUsd } : {}),
      emailCodeSignIn,
      ...(ownerEmail ? { ownerEmail } : {}),
      ...(seedBoard ? { seedBoard } : {}),
      // Browser Sentry DSN — box config, never the repo (see ServerOptions).
      ...(sentryDsn ? { sentryDsn } : {}),
      // …and the deploy it should call itself, when this start is a published
      // release. Same string `initServerSentry` got above.
      ...(sentryDsn && releaseSourceRef ? { sentryRelease: releaseSourceRef } : {}),
      // …and the environment it runs in, the same string the server stamps.
      ...(sentryDsn ? { sentryEnvironment } : {}),
      cfAccess,
      ...(signIn ? { signIn } : {}),
      // The share hostname and the audience of the ONE Access application in
      // front of it. Passed only when BOTH resolved: `resolveServerConfig`
      // already said loudly why it refused, and handing the list over without
      // an audience would put an unverified hostname in the classifier.
      ...(shareLinkReady ? { shareLinkHosts, shareLinkAudience: cfAccessShareAud } : {}),
      share,
      summarizer,
      ...(codeSenderChoice.sender ? { codeSender: codeSenderChoice.sender } : {}),
      authCeilings: {
        ...(authGlobalStartsPerHour ? { globalStartsPerHour: authGlobalStartsPerHour } : {}),
        ...(authPeerStartsPerHour ? { peerStartsPerHour: authPeerStartsPerHour } : {}),
      },
      ...(readyNudgeIdleMs !== undefined ? { readyNudgeIdleMs } : {}),
      ...(stallNudgeQuietMs !== undefined ? { stallNudgeQuietMs } : {}),
      ...(checkInMs !== undefined ? { checkInMs } : {}),
      ...(stallBuilderSilentMultiplier !== undefined ? { stallBuilderSilentMultiplier } : {}),
      ...(stallNudgeRepeatMs !== undefined ? { stallNudgeRepeatMs } : {}),
      ...(heldReviewItemMs !== undefined ? { heldReviewItemMs } : {}),
      ...(stallEscalateMs !== undefined ? { stallEscalateMs } : {}),
      ...(keepMovingCadenceMs !== undefined ? { keepMovingCadenceMs } : {}),
      ...(reviewJudge ? { reviewJudge } : {}),
      ...(answerCoverage ? { answerCoverage } : {}),
      promptStore,
      ...(effortEstimator ? { effortEstimator } : {}),
      ...(coachSummarizer ? { coachSummarizer } : {}),
      ...(voiceComplete ? { voiceComplete, voiceRouterArm: 'choice' as const } : {}),
      ...(voiceFeedbackTidy ? { voiceFeedbackTidy } : {}),
      ...(transcription ? { transcription } : {}),
      spokenReply,
      featuresOff: deps.featuresOff,
      ...(meetingBot ? { meetingBot } : {}),
      // On unless `CW_MEETING_CLAUDE=0` (Bryan, 2026-10-02: on by default).
      meetingClaude: process.env.CW_MEETING_CLAUDE?.trim() !== '0',
      ...(meetingBotWebhookSecret ? { meetingBotWebhookSecret } : {}),
      ...(notesComposer ? { meetingNotes: { composer: notesComposer, ...judges } } : {}),
      ...(pluginRefresher ? { pluginRefresher } : {}),
      ...(deployer ? { deployer } : {}),
      gitPush: { credential: gitPushCredential },
      // The one construction of the real discovery reader — the seam rule
      // again, and for a machine-wide file the rule is at its most useful: a
      // test that fell through to this would be reading whichever server the
      // developer's own `~/.claude` happens to name. Cached because
      // `GET /api/deploy` is the route the supervisor probes every 30s.
      // Refused on a held drive, so the last reading answers.
      discoveryEntry: cacheDiscoveryReads(() => {
        heldDrives.refuse(discoveryDir(homedir()));
        return readDiscovery(homedir());
      }),
      // The one construction of the secret writer, and the reason the option
      // has no default. macOS only: the store IS the login Keychain, so on
      // any other platform there is nowhere to put a value and the door
      // should say so (503) rather than run a command that cannot exist.
      ...(process.platform === 'darwin' ? { secretWriter: storeSecret } : {}),
      // The one naming of the settings file a grant card's Approve edits.
      // Prod only (`--no-port-walk`), or wherever CW_PERMISSION_SETTINGS_PATH
      // points: a dev or staging start writes nobody's real settings unless
      // it was told a file to use. See permission-grants.ts.
      ...(permissionSettingsPath ? { permissionSettingsPath } : {}),
    });
  } catch (err) {
    const kind = bind.classifyBindError(err);
    if (kind === 'fatal') throw err;
    if (!waitsForPort) {
      // Dev and staging: say which port, and stop. Never the next port.
      if (kind !== 'in-use') throw err;
      console.error(`[feedback] ${bind.portTakenMessage(port)}`);
      process.exit(2);
    }
    // We probed and the port was free, so reaching here means we lost a race
    // for it in the moments since. Rare, and the answer is the same: wait for
    // the port, never move off it. Going back through the probe keeps the
    // waiting cheap even though this retry does re-run the hydration.
    console.warn(
      kind === 'in-use'
        ? `[feedback] lost the race for :${port} — waiting for it, not walking`
        : `[feedback] cannot open a socket on :${port} (host resources, not the port) — waiting`,
    );
    await bind.acquirePort({
      port,
      probe: bind.probeLocalPort,
      sleep,
      log: (m) => console.warn(m.replace('[supervisor]', '[feedback]')),
    });
  }
}
port = handle.port;

// The other half of the deploy's boot verification. A deploy records its
// restart as `pending` and then dies; the only process that can honestly say
// the restart WORKED is this one, standing here — port bound, documents
// hydrated, about to serve. A boot that never reaches this line leaves the
// record pending, and the detached watchdog the deploy spawned expires it
// into `boot-failed` (deploy.ts, "Dependencies are part of the delivery").
const confirmed = deployer ? confirmDeployBoot(deployLogPath(dataDir)) : null;
if (confirmed) {
  console.log(`[deploy] boot confirmed healthy for the deploy recorded at ${confirmed.ranAt}`);
}
// The confirmation is what ties this start to a deploy in the start record.
markServerServing(serverStartsPath(dataDir), thisStart, {
  servingAt: Date.now(),
  ...(confirmed ? { deployRanAt: confirmed.ranAt } : {}),
});

const ts = tailscaleHost();
const lan = lanHostnames();
console.log(`[feedback] listening on :${port}`);
// Named only when it is not the wildcard prod relies on for tailnet/LAN
// reach — a bind address nobody chose does not need a line, one somebody
// deliberately narrowed does.
if (hostname)
  console.log(`[feedback]   bind:       ${hostname} (not the wildcard — set --host to widen)`);
console.log(`[feedback]   local:      http://localhost:${port}`);
if (ts) console.log(`[feedback]   tailscale:  http://${ts}:${port}`);
// Which base every reviewUrl / entryUrl the server hands out is built on.
// Printed only when it is NOT the obvious one, because that is the case
// where a reader would otherwise assume wrong — and because a TLS frontend
// is invisible from in here, this line is the only place the process says
// which origin its links point at.
if (publicBaseUrlOverride) console.log(`[feedback]   links use:  ${publicBaseUrlOverride}`);
for (const h of lan) console.log(`[feedback]   lan:        http://${h}:${port}`);
if (trustedHosts.length) console.log(`[feedback]   trusted:    ${trustedHosts.join(', ')}`);
// The bot callback hostname is security-relevant in the opposite direction to
// the lines below it — it is the one name here that is NOT Access-gated — so
// it says what it serves rather than only that it exists.
if (recallCallbackHost) {
  console.log(`[feedback]   recall:     ${recallCallbackHost} (bot callbacks only, 404 otherwise)`);
}
// Named at boot because the alternative is a security-relevant setting nobody
// can see. "collab" is the whole claim: Access-gated, share-scoped, and not
// the privileged surface the tailnet names get.
if (accessTunnelHosts.length && accessTunnelReady) {
  console.log(`[feedback]   collab:     ${accessTunnelHosts.join(', ')} (via Cloudflare Access)`);
}
// "operator" is the whole claim: Access-gated, and then the privileged
// surface — the one line that says the product is reachable from outside.
if (proxiedTrustedHosts.length && proxiedTrustedReady) {
  console.log(
    `[feedback]   operator:   ${proxiedTrustedHosts.join(', ')} (via Cloudflare Access, full product, ` +
      `${proxiedTrustedEmails.length} allowed ${proxiedTrustedEmails.length === 1 ? 'email' : 'emails'})`,
  );
}
if (testSignIn) {
  console.log(
    `[feedback]   test sign-in: ${testSignIn.origin} (Alice is the owner; Bob reaches what is shared with him)`,
  );
}
if (allowedOrigins.length) console.log(`[feedback]   origins:    ${allowedOrigins.join(', ')}`);
console.log(
  '[feedback]   routes:     /  /workspaces/<id>/docs/<docId>  /widget.iife.js  /demos/mockup',
);
if (cfAccess) {
  const audDisplay =
    typeof cfAccess.audience === 'string'
      ? cfAccess.audience.slice(0, 8)
      : share
        ? 'auto-from-shares'
        : 'NONE (every token refused)';
  console.log(`[feedback]   cf-access:  team=${cfAccess.teamDomain} aud=${audDisplay}…`);
}
if (share) {
  const st = handle.sharingGate.status();
  console.log(
    `[feedback]   sharing:    ${st.enabled ? 'ON — external share hosts are served' : 'OFF — every external host gets 403'}` +
      `${st.locked ? ' (LOCKED by CW_SHARING_DISABLED)' : ''}` +
      `${st.loadError ? ` (failed closed: ${st.loadError})` : ''}`,
  );
}
if (share?.config.baseHostname && share.config.cfAccountId) {
  console.log(
    `[feedback]   share-cf:   base=${share.config.baseHostname} account=${share.config.cfAccountId.slice(0, 8)}…`,
  );
}
if (!widgetDist)
  console.log('[feedback] (widget bundle not built yet — run: bun run build:widget)');
if (!markdownAppDist)
  console.log('[feedback] (markdown app not built yet — run: bun run build:workspaces-app)');

// The summary backfill is NOT here any more.
//
// It was gated on CW_SUMMARY_BACKFILL=1 at startup, which meant the only way
// to ask for a piece of catch-up work was to bounce the process. It is now
// POST /api/summaries/backfill — same sweep, same pacing, no restart. Still
// deliberate: nothing schedules it, because the backlog is billed calls.

// The update runs off the merge, not off somebody remembering.
//
// Eleven releases once sat undelivered because delivery had exactly one
// trigger: a person deciding to run one command. Nothing was broken and
// nothing said so. `claude plugin update` fetches from the marketplace, so
// polling it on a timer means a merge reaches this machine's cache on its own
// — and the only step left is the peer's own restart.
//
// This cannot interrupt anyone: it rewrites a version-keyed cache directory,
// and every running session keeps loading the path it resolved at launch. It
// is also the reason this is safe to arm without asking.
//
// Once at startup, because a prod restart is already the deploy for the
// browser client and there is no reason for the plugin to be the one artifact
// that waits.
let pluginRefreshTimer: ReturnType<typeof setInterval> | null = null;
if (pluginRefresher) {
  const say = (why: string) => {
    void pluginRefresher.refresh().then((r) => {
      // Only speak up when something changed or broke. A quiet no-op every
      // half hour in a log people read is how they stop reading it.
      if (r.changed || !r.ok) console.log(`[feedback]   plugin(${why}): ${r.message}`);
    });
  };
  say('boot');
  pluginRefreshTimer = setInterval(() => say('poll'), pluginRefreshIntervalMs);
  // Never hold the process open for a cache update.
  pluginRefreshTimer.unref();
  console.log(
    `[feedback]   plugin:     auto-refresh every ${Math.round(pluginRefreshIntervalMs / 60_000)} min ` +
      '(cache only — peers pick it up on their next restart)',
  );
}

// Project machine leads' token counts for budget watch, in prod alone; once
// now and every interval after (machine-burn-timer.ts).
void startMachineBurnTimer(machineBurnIntervalMs, repoRoot)?.tick();

// Graceful shutdown
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, async () => {
    // The other end of that gap, before anything that could hang.
    markServerShutdown(serverStartsPath(dataDir), thisStart, Date.now());
    console.log(`[feedback] shutting down (${sig})`);
    // Report whatever the current squelch window was still counting; nothing
    // else will ask for it once the process is gone.
    logSquelch.flush();
    // Cancels an in-flight backfill; without it a paced drain keeps spending
    // on a process that is on its way out.
    summarizer.dispose();
    if (pluginRefreshTimer) clearInterval(pluginRefreshTimer);
    await handle.stop();
    await flushServerSentry();
    // Non-zero after a deploy asked for a restart, so the supervisor exits
    // non-zero and launchd relaunches it; 0 for any other stop.
    process.exit(shutdownExitCode());
  });
}
