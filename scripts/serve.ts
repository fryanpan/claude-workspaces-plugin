#!/usr/bin/env bun
/**
 * Starts the feedback server on its port and prints URLs for every
 * network surface the user might want:
 *
 *   http://localhost:<port>             — this machine only
 *   http://<tailscale-host>:<port>      — any device on the tailnet
 *   http://<lan-host-or-ip>:<port>      — any device on the same wifi
 *
 * No tunnels, no DNS, no cloudflared. The project assumes the devices
 * doing the reviewing (Bryan's phone, a teammate's laptop) are on the
 * same Tailscale network or local network as the host machine.
 *
 * Usage:
 *   bun run scripts/serve.ts --data-dir <path> [--port <n>] [--host <addr>] [--no-watch]
 *
 * The data dir is required: `--data-dir`, or CW_DATA_DIR (what prod's plist
 * sets). A busy port refuses a dev start and is waited for under --no-watch;
 * no start moves to another port.
 *
 * Modes:
 *   default     — DEV: server runs under `bun --watch` (hot-reload on any
 *                 imported change) + a workspaces-app bundler in --watch mode.
 *   --no-watch  — PROD: installs dependencies from bun.lock, rebuilds the
 *                 browser bundles once, publishes them as
 *                 an immutable client release outside this checkout, and runs
 *                 the server as a plain long-lived process against it. No
 *                 bundler, no hot-reload: deploys are deliberate (git pull +
 *                 restart), and a --watch reload once left the server
 *                 alive-but-unbound and took the fleet-shared review server
 *                 down. This mode is what the launchd service runs.
 *
 * Stops cleanly on Ctrl+C.
 */
// Static imports are resolved before a line of this file runs, so the ones
// here must never reach node_modules: they are what runs BEFORE the install,
// and a package a pull just added cannot be imported until it has run. The
// rest are loaded with `await import` once `installBeforeBoot` returns.
// supervisor-install.test.ts boots this from a copy with no node_modules.
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PreparedClient } from '../packages/server/src/client-release.ts';
import {
  installBeforeBoot,
  supervisorInstallGate,
} from '../packages/server/src/dependency-install.ts';
import { DEPLOY_RESTART_EXIT_CODE } from '../packages/server/src/deploy-restart.ts';
import { stamped } from '../packages/server/src/log-stamp.ts';
import { resolveStartContract } from '../packages/server/src/start-contract.ts';
import { runInherited, supervisorBootSteps } from '../packages/server/src/supervisor-boot-steps.ts';
import { STOP_SIGNALS, stopExitCode, stopLogLine } from '../packages/server/src/supervisor-stop.ts';

/**
 * A supervisor diagnostic, with the clock the log file does not provide.
 *
 * Every line this writes is about WHEN something happened — the health probe
 * failing, a restart, a child that would not die, a server that crashed young
 * — and until now none of them carried a timestamp. launchd does not add one,
 * so the err log was a pile of undated lines: 22 "alive-but-unbound"
 * occurrences that could not be placed on either side of a reboot, against a
 * criterion that asks for zero in a 24h window. An undated log cannot answer
 * a question with "24h" in it.
 *
 * Every diagnostic goes through here rather than being stamped at the call
 * site, so a line added to the watchdog later gets the clock for free.
 *
 * Stamping `console.error` is safe HERE and would not be in the server.
 * `installLogSquelch` bounds a hot error loop by collapsing repeats of an
 * IDENTICAL line, and a per-call timestamp makes every occurrence distinct,
 * which is how this repo once produced a 341 MiB log. That squelch is
 * installed in `packages/server/src/bin.ts` — the SERVER child. The
 * supervisor is a separate process and installs none, so there is no ceiling
 * here for a stamp to defeat. See the note in `log-stamp.ts`.
 */
function note(line: string): void {
  console.error(stamped(line));
}

const args = process.argv.slice(2);
function arg(name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  if (i >= 0 && args[i + 1]) return args[i + 1];
  return undefined;
}
const noWatch = args.includes('--no-watch');

// Armed first, because the boot below can run for minutes and a signal with no
// handler kills this process, which launchd's KeepAlive does not promise to
// relaunch. `stopWith` exits until there are children to stop.
let stopWith: (code: number) => void = (code) => process.exit(code);
for (const sig of STOP_SIGNALS) {
  process.on(sig, () => {
    const code = stopExitCode(sig, noWatch);
    const line = stopLogLine(sig, code);
    if (line) note(line);
    stopWith(code);
  });
}

// The bind address, passed through to the server. Unset keeps Bun's wildcard,
// which the tailnet and LAN addresses need; `--host 127.0.0.1` keeps the
// server on this machine only.
const host = arg('host');

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..');
// The port, the data dir and whether a busy port is waited for — one pure
// rule, so prod's own start is tested (start-contract.ts). No data dir is no
// start: prod's plist sets CW_DATA_DIR and `bun run dev` passes `--data-dir
// data`. Resolved here so a relative flag means the same directory to the
// child.
const start = resolveStartContract(args, process.env);
if (!start.ok) {
  note(`[supervisor] ${start.error}`);
  process.exit(2);
}
const requestedPort = start.port;
const waitsForPort = start.waitsForPort;
const dataDir = resolve(start.dataDir);

// PROD: dependencies first — the builds, the server and the rest of this
// supervisor import them. A failed install boots only when bun.lock and the
// manifests are what the last successful install left; otherwise this waits,
// on a backoff, until one succeeds. See `installBeforeBoot` for why it
// neither boots over changed inputs nor exits into a launchd respawn loop. The health watchdog below is armed only after
// this returns; before it, it would find nothing listening and exit into
// that same loop.
// Each pre-spawn step names itself and its duration (supervisor-boot-steps.ts):
// on 20 Nov a restart spent 14 silent minutes in them.
const boot = supervisorBootSteps(note);
if (noWatch)
  await boot.step('bun install', () =>
    installBeforeBoot(supervisorInstallGate(repoRoot, dataDir, note)),
  );

const { publishDiscovery, releaseDiscovery } = await import(
  '../packages/core/src/discovery-file.ts'
);
const { readRenamedEnv } = await import('../packages/core/src/env-names.ts');
const { clientReleaseRoot, prepareClientRelease } = await import(
  '../packages/server/src/client-release.ts'
);
const { readDeploySource } = await import('../packages/server/src/deploy-source.ts');
const { acquirePort, portTakenMessage, probeLocalPort } = await import(
  '../packages/server/src/port-bind.ts'
);
const { createHealthWatchdog, probeHealth } = await import(
  '../packages/server/src/supervisor-health.ts'
);
const { FIRST_BIND_GRACE_MS, fileRestartLedger, restartLedgerPath } = await import(
  '../packages/server/src/supervisor-restarts.ts'
);
const { reapChildren } = await import('../packages/server/src/supervisor-reap.ts');
const { captureHang, spawnCommand } = await import(
  '../packages/server/src/supervisor-hang-capture.ts'
);

// What this deploy source is parked on, stamped into the release so the served
// client can say what it was built from. `-dirty` is NOT `git describe
// --dirty`: this checkout also hosts bound review documents, so a modified
// tracked file under `docs/` is an ordinary editing session rather than an
// uncommitted build. See `packages/server/src/deploy-source.ts` for the rule,
// which is an ignore list closed by default — anything this deploy builds or
// serves still earns the suffix.
//
// Best-effort: no git, no repo, a slow filesystem, and the publish carries on
// with a timestamp alone rather than failing a deploy over a label.
const deploySource = noWatch
  ? await boot.step('git describe', () => {
      const source = readDeploySource(repoRoot);
      if (!source)
        note('[supervisor] git describe failed or ran past 5s; the release carries no source ref');
      return source;
    })
  : null;

// No start moves to another port (port-bind.ts says why). Under launchd the
// port is part of the contract — the discovery file, peers' CW_BASE_URL, the
// Cloudflare tunnel and this supervisor's own bind-health watchdog all name
// it — so a prod server that quietly moved to 8788 is invisible to every one
// of them. On 2026-08-29 that invisibility is precisely what let the watchdog
// kill and relaunch nine healthy servers in a row while their predecessors
// stayed up.
//
// So prod WAITS for its port, in this process, with backoff. The wait happens
// here, BEFORE the client builds and before the child hydrates 5,622
// documents, so a busy port costs a log line rather than a full relaunch.
// Dev exits instead, naming the port.
async function resolvePort(): Promise<number> {
  if (!waitsForPort) {
    const kind = await probeLocalPort(requestedPort);
    if (kind === 'in-use') {
      note(`[supervisor] ${portTakenMessage(requestedPort)}`);
      process.exit(2);
    }
    return requestedPort;
  }
  await acquirePort({
    port: requestedPort,
    probe: probeLocalPort,
    sleep: (ms) =>
      new Promise((r) => {
        setTimeout(r, ms);
      }),
    log: (m) => note(m),
  });
  return requestedPort;
}
const port = await boot.step(`port :${requestedPort}`, resolvePort);

// PROD deploy step. Two problems, one sequence:
//
//   1. The served bundles used to be whatever the last deploy left in dist/,
//      and nothing enforced that a deploy rebuilt them. 2026-08-11: generated
//      thread summaries merged, the server restarted, and every browser kept
//      loading a pre-feature app.js. So: rebuild both bundles here, once,
//      before the server starts — restart == deploy.
//
//   2. The server then served `packages/workspaces-app/dist` FROM THIS CHECKOUT,
//      per request. That made building anywhere in this checkout a deploy to
//      the whole fleet, and made the served client track whichever commit the
//      working tree happened to be parked on. So: copy the built bundles into
//      an immutable release directory outside any working tree and serve that
//      (client-release.ts). The switch is a rename, never a copy over live
//      files, so there is no instant where a half-populated directory is
//      being served.
//
// A failed build keeps the previous release live (stale beats down), loudly.
// Dependencies were installed above, before this file's imports.
const clientArgs: string[] = [];
// DEV: the widget has no watcher, so build it once. Without this a fresh clone
// serves no /widget.iife.js, and a mockup or dev server takes no comments.
if (!noWatch) {
  const r = spawnSync('bun', ['run', join(repoRoot, 'packages', 'widget', 'scripts', 'build.ts')], {
    stdio: 'inherit',
  });
  if (r.status !== 0) note('[supervisor] widget build FAILED — mockups will take no comments');
}
if (noWatch) {
  const failures: string[] = [];
  for (const pkg of ['widget', 'workspaces-app']) {
    const status = await boot.step(`${pkg} build`, () =>
      runInherited('bun', ['run', join(repoRoot, 'packages', pkg, 'scripts', 'build.ts')]),
    );
    if (status !== 0) {
      failures.push(pkg);
      note(`[supervisor] ${pkg} build FAILED`);
    }
  }

  const root = clientReleaseRoot();
  // A failed build must not be published even if dist LOOKS complete — the
  // workspaces-app build writes app.js before its second entrypoint, so a late
  // failure leaves a dist that passes a file-existence check and is wrong.
  // `buildError` is how prepareClientRelease is told that, so BOTH kinds of
  // failure land in the same ledger and the board sees either one.
  const prepared: PreparedClient = prepareClientRelease({
    root,
    sources: {
      widget: join(repoRoot, 'packages', 'widget', 'dist'),
      markdownApp: join(repoRoot, 'packages', 'workspaces-app', 'dist'),
    },
    // What the served client was built FROM. Freshness of the artifact is not
    // freshness of the source: a checkout parked on an old commit builds
    // successfully and stamps a current timestamp on old code, so the release
    // has to carry the commit as well as the clock — and the modified paths,
    // so a reader can judge the `-dirty` decision instead of trusting it.
    ...(deploySource ?? {}),
    ...(failures.length > 0 ? { buildError: `${failures.join(' + ')} build failed` } : {}),
  });

  if (prepared.stale) {
    note(
      `[supervisor] client NOT republished (${prepared.error ?? 'unknown'}; ` +
        `${prepared.consecutiveFailures} in a row) — ` +
        (prepared.releaseDir
          ? `serving the last good release ${prepared.releaseDir}`
          : 'and there is no previous release, so no client will be served'),
    );
  } else {
    console.log(
      `[supervisor] client release: ${prepared.releaseDir}` +
        (deploySource ? ` (source ${deploySource.sourceRef})` : '') +
        // Named rather than counted: "3 modified files" makes a reader go
        // looking, which is the cost this is meant to remove.
        (deploySource?.dirtyPaths ? ` modified: ${deploySource.dirtyPaths.join(', ')}` : ''),
    );
  }

  if (prepared.widget) clientArgs.push('--widget-dist', prepared.widget);
  if (prepared.markdownApp) clientArgs.push('--workspaces-app-dist', prepared.markdownApp);
  // Only the process that publishes may report on the published client. Dev
  // and staging share this machine's default release root while serving their
  // own dist, so arming them would put PROD's deploy state on a board that is
  // not serving prod's client.
  clientArgs.push('--client-release-root', root);
}

// DEV supervises two processes so code is never stale:
//   1. The HTTP/WS server via `bun --watch` — restarts on any imported
//      TypeScript change under packages/**.
//   2. The workspaces-app bundler in --watch mode — rebuilds dist on any
//      src/**/*.{ts,css} or index.html change.
// PROD (--no-watch) runs neither watcher: the server is a plain long-lived
// process serving a client release published above, which nothing can change
// while it runs.
const pluginRefreshMinutes = (() => {
  const raw = Number(readRenamedEnv(process.env, 'CW_PLUGIN_REFRESH_MINUTES') ?? '30');
  return Number.isFinite(raw) && raw >= 0 ? raw : 30;
})();
const pluginRefreshArgs =
  noWatch && pluginRefreshMinutes > 0
    ? ['--plugin-refresh-interval-ms', String(Math.round(pluginRefreshMinutes * 60_000))]
    : [];

// PROD only: copy each project machine lead's token counts to where budget
// watch reads them (packages/server/src/machine-burn-timer.ts). 0 turns it off.
const machineBurnMinutes = (() => {
  const raw = Number(process.env.CW_MACHINE_BURN_MINUTES ?? '15');
  return Number.isFinite(raw) && raw >= 0 ? raw : 15;
})();
const machineBurnArgs =
  noWatch && machineBurnMinutes > 0
    ? ['--machine-burn-interval-ms', String(Math.round(machineBurnMinutes * 60_000))]
    : [];

const serverArgs = [
  'run',
  join(repoRoot, 'packages', 'server', 'src', 'bin.ts'),
  '--port',
  String(port),
  // PROD only: the port is the contract, so the child waits for it too. Without this the supervisor waits politely for 8787, hands the
  // child 8787, and the child binds 8788 the moment anything else is holding
  // it — which is invisible to the bind-health watchdog below (it polls the
  // port it ASKED for) and was the engine of the 2026-08-29 restart storm.
  ...(noWatch ? ['--no-port-walk'] : []),
  // Where the durable record lives. Passed explicitly — and in every mode —
  // because until now the child resolved it alone, which made prod's corpus
  // an unstated consequence of where the checkout sat: nothing the supervisor
  // printed, and nothing a plist could move. It is now always named: the flag
  // or CW_DATA_DIR, and no default.
  '--data-dir',
  dataDir,
  ...(host ? ['--host', host] : []),
  // PROD only: the published release to serve. Empty in dev, where the
  // bundler watches this checkout's dist and the server should follow it.
  ...clientArgs,
  // PROD only: keep this machine's plugin cache current on a timer, so a
  // merge reaches peers without anyone remembering to run the update. Dev and
  // staging must NOT do this — they are copies of the deploy source, and a
  // `bun run staging` that quietly updated the fleet's plugin would be the
  // same class of accident as building bundles in the primary checkout.
  // Override the cadence with CW_PLUGIN_REFRESH_MINUTES; 0 turns it off.
  ...pluginRefreshArgs,
  ...machineBurnArgs,
  // PROD only: let this server pull its own deploy source and restart
  // itself, so shipping stops needing a person with a shell in the primary
  // checkout. Dev and staging must NOT — they are copies of that checkout,
  // and a `bun run staging` that fast-forwarded it and bounced the launchd
  // service would be the same class of accident as building bundles there.
  //
  // Note what enabling this presumes and what it does not: the restart is
  // launchd relaunching the supervised job, which re-reads the plist launchd
  // already has. It does not reinstall the plist, so the environment
  // baked in at install time (CW_PUBLIC_BASE_URL) is carried across a deploy
  // untouched. Changing that is still `scripts/launchd/install.sh`.
  ...(noWatch ? ['--deploy'] : []),
];
if (!noWatch) serverArgs.unshift('--watch');
const server = spawn('bun', serverArgs, {
  stdio: 'inherit',
  env: { ...process.env, NODE_ENV: noWatch ? 'production' : 'dev' },
});
const mdApp: ChildProcess | null = noWatch
  ? null
  : spawn(
      'bun',
      ['run', join(repoRoot, 'packages', 'workspaces-app', 'scripts', 'build.ts'), '--watch'],
      { stdio: 'inherit', env: { ...process.env, NODE_ENV: 'dev' } },
    );
const children = (): ChildProcess[] => (mdApp ? [server, mdApp] : [server]);

// Publish the live port so the claude-workspaces MCP (and any other local
// agent tooling) can discover whichever port `scripts/serve.ts` ended
// up on. The MCP reads this file if $CW_BASE_URL isn't set.
//
// Only ever the CURRENT name. Readers still fall back to the old directory
// (see `resolveDiscoveryFile`) because the flag day does not order the server
// restart against each session's respawn — but writing both would leave a
// stale port behind for whichever reader checked the old one first.
//
// The slot is machine-wide — the path is built from $HOME alone, because a
// READER has no port to key on — so publishing is a claim, not a write. A
// second server on another port declines it while the first is alive, and
// `publishedPid` stays null so its cleanup knows the entry is not its to
// remove. On 2026-08-30 that unconditional write, and the unconditional
// unlink below, cost prod its entry to a throwaway supervisor.
const publishedPid =
  publishDiscovery({ home: homedir(), port, pid: server.pid as number }) === 'claimed'
    ? (server.pid as number)
    : null;
if (publishedPid === null)
  console.log(
    `[supervisor] another server owns the discovery entry; :${port} is not publishing it`,
  );

// bin.ts prints its own URL banner (tailscale + lan + localhost), so we
// stay quiet here — just leave a hint after about the review URL shape.
console.log('');
console.log('[supervisor] markdown review: .../review/<docId>?as=<your-name>');
console.log('[supervisor] demo mockup:    .../demos/mockup');
console.log('[supervisor] mobile preview: append  &mobile=iphone16pm  to a review URL');
if (noWatch) console.log('[supervisor] mode: prod (no hot-reload; health watchdog on)');
// Named on every start because "which corpus is this serving" was previously
// answerable only by deriving it from the checkout's location, and a server
// that booted against the wrong one looked identical to a healthy one.
console.log(`[supervisor] data dir: ${dataDir}`);
console.log('');

let cleaningUp = false;

/** How long a child gets to honour SIGTERM before we stop being polite. */
const SHUTDOWN_GRACE_MS = 5_000;
const SIGKILL_GRACE_MS = 2_000;

const stillRunning = (): ChildProcess[] =>
  children().filter((p) => p.exitCode === null && p.signalCode === null);

/** Tear down children + discovery file and exit. `code` decides whether
 *  launchd (KeepAlive: SuccessfulExit=false) respawns us: non-zero always in
 *  prod, whether a child died, the server went unbound or a stop signal
 *  arrived (supervisor-stop.ts); 0 only for a stop in a developer's terminal. */
function cleanup(code: number): void {
  if (cleaningUp) return;
  cleaningUp = true;
  releaseDiscovery({ home: homedir(), ourPublishedPid: publishedPid });
  // See `supervisor-reap.ts`: SIGTERM, then SIGKILL, then a line naming any
  // pid the kernel would not let die.
  void reapChildren({
    children,
    now: Date.now,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log: note,
    termGraceMs: SHUTDOWN_GRACE_MS,
    killGraceMs: SIGKILL_GRACE_MS,
  }).then(() => process.exit(code));
}

// Last-resort orphan guard. `cleanup` covers the paths we know about; this
// covers the ones we do not — an uncaught throw, an explicit process.exit
// elsewhere, a code path added later. It must be synchronous, so SIGKILL is
// the only option available here.
process.on('exit', () => {
  for (const p of stillRunning()) {
    try {
      p.kill('SIGKILL');
    } catch {}
  }
});
// A child exiting unexpectedly is a failure — exit non-zero so launchd
// respawns a healthy supervisor (the old code exited 0 here, which meant a
// crashed server was NOT respawned).
//
// But a child that dies IMMEDIATELY, every time, is the outage's cost
// structure with a different trigger: launchd's ThrottleInterval is 10s, and
// each relaunch re-runs two client builds and re-hydrates every persisted
// document before it can fail again. So when the server dies young, hold
// before exiting. This is a damper, not exponential backoff — the supervisor
// keeps no state across launchd relaunches, so it cannot know it is the
// fourth attempt — but it turns a 10s hot loop into a ~30s one and costs
// nothing when the server was healthy and something else killed it.
const FAST_CRASH_MS = 30_000;
const FAST_CRASH_HOLD_MS = 20_000;
const spawnedAt = Date.now();
server.on('exit', (code) => {
  const uptimeMs = Date.now() - spawnedAt;
  // A deploy restart is the server asking to be relaunched, not a crash: no
  // hold, whatever its age (deploy-restart.ts).
  if (cleaningUp || code === DEPLOY_RESTART_EXIT_CODE || uptimeMs >= FAST_CRASH_MS) {
    cleanup(1);
    return;
  }
  note(
    `[supervisor] server died ${Math.round(uptimeMs / 1000)}s after starting — ` +
      `holding ${FAST_CRASH_HOLD_MS / 1000}s before exiting, so relaunching does not ` +
      'become a hot loop of client builds and document hydration',
  );
  setTimeout(() => cleanup(1), FAST_CRASH_HOLD_MS);
});
mdApp?.on('exit', () => cleanup(1));
stopWith = cleanup;

// Health watchdog (prod only). The failure that took prod down was the
// server process staying ALIVE but no longer LISTENING (a --watch reload
// wedge), and the one after it was a server still listening whose main thread
// had stopped running. launchd's KeepAlive sees neither — the process is up.
// So ask the server a question every CHECK_MS and read the answer (see
// supervisor-health.ts for why a TCP connect is not an answer); after
// MAX_FAILS unanswered probes in a row, exit non-zero so launchd respawns it —
// at most WATCHDOG_RESTART_POLICY often, a limit kept in a file because each
// restart ends this process.
//
// The third failure, and the one this watchdog CAUSED: a child that has not
// bound yet. The builds above finish before the spawn, but the child still
// hydrates every persisted document before its own bind, and an unbound port
// read as a dead server is a restart that kills a boot which was going to
// succeed — twice on 2026-09-16, each costing another pair of builds and
// another hydration. So the first bind of this supervisor's life gets
// `firstBindGraceMs` below, and only the first: once anything has answered on
// this port, an unbound port is the reload wedge again and acts on the old
// budget.
//
// This polls the port we ASKED for, which is only the same as the port the
// child BOUND because no start moves off its port, and prod waits for it on
// both sides (`waitsForPort` above, `--no-port-walk` in serverArgs). When that invariant did not hold,
// this watchdog was the outage: the child bound 8788, the watchdog polled
// 8787, declared a healthy server unbound, and restarted it — nine times,
// leaking a fully-hydrated server on each pass. Do not re-enable walking in
// prod without giving the child a way to report the port it actually got.
if (noWatch) {
  // `setInterval` fires its first callback one CHECK_MS after it is armed, so
  // these three numbers mean: first probe at GRACE_MS + CHECK_MS (45s), first
  // restart at GRACE_MS + MAX_FAILS * CHECK_MS (75s). Written out because the
  // 75s was being read as 45s, and it is the budget a boot actually gets.
  const GRACE_MS = 15_000; // let the server bind before the first check
  const CHECK_MS = 30_000;
  const MAX_FAILS = 2; // so 75s unanswered from here before we act
  const watchdog = createHealthWatchdog({
    probe: () => probeHealth(port),
    maxFails: MAX_FAILS,
    ledger: fileRestartLedger(restartLedgerPath(dataDir)),
    log: note,
    label: `:${port}`,
    restart: () => cleanup(1),
    // Those 75s are a budget for a server that HAS bound. The child hydrates
    // every persisted document before its bind, so the first bind gets its own,
    // much longer window — see FIRST_BIND_GRACE_MS for what it is derived from.
    // Passed rather than defaulted so this block names every timing it runs on.
    //
    // It is the BASE, not the whole story: the watchdog reads the ledger when
    // it arms and doubles this for each restart in the last hour that killed a
    // boot which had never bound, up to FIRST_BIND_GRACE_MAX_MS. That is the
    // difference between surviving one slow boot and surviving a machine on
    // which no boot finishes — 23:12Z on 16 September was the second.
    firstBindGraceMs: FIRST_BIND_GRACE_MS,
    // A hang leaves no line of its own: the server logs `[loop] blocked` when
    // a block ENDS, and this restart ends the process first. So before a
    // no-answer restart, record a stack sample and the machine's memory state
    // (supervisor-hang-capture.ts), bounded so the restart is late by a few
    // seconds at most.
    captureBeforeRestart: () =>
      captureHang({ pid: server.pid, dataDir, run: spawnCommand, log: note }),
  });
  setTimeout(() => {
    const timer = setInterval(() => {
      if (cleaningUp) return;
      void watchdog.tick().then((outcome) => {
        if (outcome === 'restart') clearInterval(timer);
      });
    }, CHECK_MS);
    timer.unref?.();
  }, GRACE_MS);
}
