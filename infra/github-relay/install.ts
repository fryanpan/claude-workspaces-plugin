/**
 * `bun run github-relay:install` (`install-cli.ts`): run the GitHub relay as a
 * LaunchAgent, so it outlives the session that started it.
 *
 * In order:
 *  1. Reads the config: the file `--config` names (the one
 *     `docs/process/project-machine.md` step 4 writes), else the installed
 *     copy. It is checked as the relay will check it, Keychain entries
 *     included, so an install never loads a relay that refuses to start. No
 *     secret value is printed or written.
 *  2. Writes the config to `<support>/github-relay/github-relay.json` at mode
 *     600 when it changed.
 *  3. Writes the LaunchAgent (`install-plan.ts`) when it changed, and loads
 *     it, or restarts it when the config changed or `--restart` asks (the
 *     relay reads the Keychain only at start). A restart a change owed and
 *     launchctl refused is kept in `restart-pending` and retried by the next
 *     run. Nothing changed, nothing owed and loaded: left running.
 *  4. Checks the relay logged `running: N board(s)`.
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
import { join } from 'node:path';
import type { LaunchctlResult } from '../../packages/server/src/deploy-relays.ts';
import {
  type SecretReader,
  parseGithubRelayConfig,
} from '../../packages/server/src/github-relay/relay-config.ts';
import { GITHUB_RELAY_LABEL, githubRelayPaths, githubRelayPlist } from './install-plan.ts';

export interface GithubRelayInstallOptions {
  dryRun: boolean;
  /** The config to install; absent, the installed copy is reused. */
  config?: string;
  /** Restart the relay even when nothing the installer writes changed. */
  restart?: boolean;
}

export interface GithubRelayInstallIo {
  home: string;
  uid: number;
  launchctl: (args: string[]) => LaunchctlResult;
  /** One Keychain value; used only to check the config, never shown. */
  secret: SecretReader;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  out: (line: string) => void;
  /** How long to wait for the relay's "running" line. */
  startWaitMs?: number;
}

const readOr = (path: string, fallback: string) =>
  existsSync(path) ? readFileSync(path, 'utf8') : fallback;

function writePrivate(path: string, text: string): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

const RUNNING = /\[github-relay\] running: \d+ board\(s\)/g;
const REFUSED = /\[github-relay\] refusing to start: .*/g;

export async function runGithubRelayInstall(
  opts: GithubRelayInstallOptions,
  io: GithubRelayInstallIo,
): Promise<number> {
  const say = (line: string) => io.out(`[github-relay:install] ${line}`);
  const paths = githubRelayPaths(io.home);

  // 1. The config, checked as the relay checks it.
  const source = opts.config ?? paths.config;
  if (!existsSync(source)) {
    throw new Error(
      opts.config
        ? `${opts.config} does not exist`
        : `no config installed at ${paths.config}: pass --config <the file project-machine.md step 4 writes>`,
    );
  }
  const configText = readFileSync(source, 'utf8');
  const parsed = parseGithubRelayConfig(configText, io.secret);
  if ('error' in parsed) throw new Error(`refusing ${source}: ${parsed.error}`);
  const want = `running: ${parsed.boards.length} board(s)`;
  const plistText = githubRelayPlist(paths);
  const configChanged = readOr(paths.config, '') !== configText;
  const plistChanged = readOr(paths.plist, '') !== plistText;
  const domain = `gui/${io.uid}`;
  const target = `${domain}/${GITHUB_RELAY_LABEL}`;

  if (opts.dryRun) {
    say(configChanged ? `would write ${paths.config} (mode 600)` : `${paths.config} is unchanged`);
    say(plistChanged ? `would write ${paths.plist}` : `${paths.plist} is unchanged`);
    say(`would (re)start ${GITHUB_RELAY_LABEL} if it is not loaded or anything it reads changed`);
    return 0;
  }

  // 2. The config. A restart owed by a change is recorded BEFORE the change
  // is written and cleared only once the relay logs that it is running, so a
  // failed bootstrap, kickstart or start is retried by the next run rather
  // than hidden by files that now compare equal.
  mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
  const owed = existsSync(paths.pending);
  if (configChanged || plistChanged) writeFileSync(paths.pending, '', { mode: 0o600 });
  if (configChanged) writePrivate(paths.config, configText);
  chmodSync(paths.config, 0o600);
  say(configChanged ? `wrote ${paths.config}` : `${paths.config} is unchanged`);

  // 3. The LaunchAgent. The log's length now, so the check reads only what
  // the relay writes after this start.
  const logFrom = existsSync(paths.log) ? statSync(paths.log).size : 0;
  mkdirSync(join(io.home, 'Library', 'LaunchAgents'), { recursive: true });
  if (plistChanged) writeFileSync(paths.plist, plistText, { mode: 0o644 });
  const loaded = io.launchctl(['print', target]).status === 0;
  const restarted = configChanged || plistChanged || owed || !loaded || opts.restart === true;
  if (!restarted) {
    say(`${GITHUB_RELAY_LABEL} is loaded and nothing it reads changed; not restarted`);
  } else if (plistChanged || !loaded) {
    if (loaded) io.launchctl(['bootout', target]);
    const r = io.launchctl(['bootstrap', domain, paths.plist]);
    if (r.status !== 0) throw new Error(`launchctl bootstrap failed: ${r.stderr.trim()}`);
    say(`loaded ${GITHUB_RELAY_LABEL}`);
  } else {
    const r = io.launchctl(['kickstart', '-k', target]);
    if (r.status !== 0) throw new Error(`launchctl kickstart failed: ${r.stderr.trim()}`);
    say(`restarted ${GITHUB_RELAY_LABEL}`);
  }

  // 4. The check: this start's line, or the last start's when nothing restarted.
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
  if (last.running?.endsWith(want)) {
    // Owed until the relay is seen running, so a start that fails is retried.
    rmSync(paths.pending, { force: true });
    say(`${GITHUB_RELAY_LABEL} logged "${want}" in ${paths.log}`);
    return 0;
  }
  say(
    last.refused
      ? `the relay did not start: ${last.refused.replace('[github-relay] ', '')}`
      : `the relay did not log "${want}" in ${paths.log}; read it`,
  );
  return 1;
}
