/**
 * Running one of this repo's relays as a LaunchAgent: the steps the GitHub
 * relay's installer and the git relay's share. Each names its agent in a
 * `RelayInstallSpec`; this writes what changed, loads or restarts the agent,
 * and waits for the line it logs once it runs.
 *
 * A restart a change owed and launchctl refused is kept in `restart-pending`
 * and retried by the next run, so it is not hidden by files that now compare
 * equal. Nothing changed, nothing owed and loaded: left running.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { LaunchctlResult } from '../../packages/server/src/deploy-relays.ts';

export interface RelayInstallOptions {
  dryRun: boolean;
  /** Restart the relay even when nothing the installer writes changed. */
  restart?: boolean;
}

export interface RelayInstallIo {
  home: string;
  uid: number;
  launchctl: (args: string[]) => LaunchctlResult;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  out: (line: string) => void;
  /** How long to wait for the relay's "running" line. */
  startWaitMs?: number;
}

export interface RelayPlistPaths {
  log: string;
  bun: string;
  repo: string;
}

export interface RelayInstallSpec {
  /** The tag on the relay's own log lines, `[<name>] running: …`. */
  name: string;
  label: string;
  paths: RelayPlistPaths & { config: string; pending: string; plist: string };
  /** The checked config to write, as text. */
  configText: string;
  plistText: string;
  /** What the relay logs when it has started on this config. */
  want: string;
}

const xml = (s: string) =>
  s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');

/** A relay's LaunchAgent: its entry point from prod's checkout, started at
 *  load, restarted when it exits, its stderr (the "running" line) in the log. */
export function relayPlist(
  label: string,
  entry: string,
  env: Record<string, string>,
  p: RelayPlistPaths,
): string {
  const vars = Object.entries(env)
    .map(([k, v]) => `    <key>${xml(k)}</key>\n    <string>${xml(v)}</string>\n`)
    .join('');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${label}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(p.bun)}</string>
    <string>${xml(`${p.repo}/${entry}`)}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${xml(p.repo)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${vars}  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>StandardOutPath</key>
  <string>${xml(p.log)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(p.log)}</string>
</dict>
</plist>
`;
}

const readOr = (path: string, fallback: string) =>
  existsSync(path) ? readFileSync(path, 'utf8') : fallback;

function writePrivate(path: string, text: string): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

/** Bring the agent up to date; 0 when it logged that it is running. */
export async function runRelayInstall(
  spec: RelayInstallSpec,
  opts: RelayInstallOptions,
  io: RelayInstallIo,
): Promise<number> {
  const { name, label, paths, configText, plistText, want } = spec;
  const say = (line: string) => io.out(`[${name}:install] ${line}`);
  const RUNNING = new RegExp(`\\[${name}\\] running: .*`, 'g');
  const REFUSED = new RegExp(`\\[${name}\\] refusing to start: .*`, 'g');
  const configChanged = readOr(paths.config, '') !== configText;
  const plistChanged = readOr(paths.plist, '') !== plistText;
  const domain = `gui/${io.uid}`;
  const target = `${domain}/${label}`;

  if (opts.dryRun) {
    say(configChanged ? `would write ${paths.config} (mode 600)` : `${paths.config} is unchanged`);
    say(plistChanged ? `would write ${paths.plist}` : `${paths.plist} is unchanged`);
    say(`would (re)start ${label} if it is not loaded or anything it reads changed`);
    return 0;
  }

  // The config. A restart owed by a change is recorded BEFORE the change
  // is written and cleared only once the relay logs that it is running, so a
  // failed bootstrap, kickstart or start is retried by the next run rather
  // than hidden by files that now compare equal.
  mkdirSync(dirname(paths.pending), { recursive: true, mode: 0o700 });
  mkdirSync(dirname(paths.config), { recursive: true, mode: 0o700 });
  const owed = existsSync(paths.pending);
  if (configChanged || plistChanged) writeFileSync(paths.pending, '', { mode: 0o600 });
  if (configChanged) writePrivate(paths.config, configText);
  chmodSync(paths.config, 0o600);
  say(configChanged ? `wrote ${paths.config}` : `${paths.config} is unchanged`);

  // The LaunchAgent. The log's length now, so the check reads only what
  // the relay writes after this start.
  const logFrom = existsSync(paths.log) ? statSync(paths.log).size : 0;
  mkdirSync(join(io.home, 'Library', 'LaunchAgents'), { recursive: true });
  if (plistChanged) writeFileSync(paths.plist, plistText, { mode: 0o644 });
  const loaded = io.launchctl(['print', target]).status === 0;
  const restarted = configChanged || plistChanged || owed || !loaded || opts.restart === true;
  if (!restarted) {
    say(`${label} is loaded and nothing it reads changed; not restarted`);
  } else if (plistChanged || !loaded) {
    if (loaded) io.launchctl(['bootout', target]);
    const r = io.launchctl(['bootstrap', domain, paths.plist]);
    if (r.status !== 0) throw new Error(`launchctl bootstrap failed: ${r.stderr.trim()}`);
    say(`loaded ${label}`);
  } else {
    const r = io.launchctl(['kickstart', '-k', target]);
    if (r.status !== 0) throw new Error(`launchctl kickstart failed: ${r.stderr.trim()}`);
    say(`restarted ${label}`);
  }

  // The check: this start's line, or the last start's when nothing restarted.
  const deadline = io.now() + (io.startWaitMs ?? 30_000);
  const seen = () => {
    const log = readOr(paths.log, '');
    const text = restarted ? log.slice(logFrom) : log;
    // Whichever came last: an old "running" line followed by a refusal is a
    // relay that no longer starts.
    const running = [...text.matchAll(RUNNING)].pop();
    const refused = [...text.matchAll(REFUSED)].pop();
    const after = (a?: RegExpExecArray, b?: RegExpExecArray) =>
      a !== undefined && (b === undefined || (a.index ?? 0) > (b.index ?? 0));
    return {
      running: after(running, refused) ? running?.[0] : undefined,
      refused: after(refused, running) ? refused?.[0] : undefined,
    };
  };
  let last = seen();
  while (last.running === undefined && last.refused === undefined && io.now() < deadline) {
    await io.sleep(250);
    last = seen();
  }
  if (last.running?.includes(want)) {
    // Owed until the relay is seen running, so a start that fails is retried.
    rmSync(paths.pending, { force: true });
    say(`${label} logged "${want}" in ${paths.log}`);
    return 0;
  }
  say(
    last.refused
      ? `the relay did not start: ${last.refused.replace(`[${name}] `, '')}`
      : `the relay did not log "${want}" in ${paths.log}; read it`,
  );
  return 1;
}
