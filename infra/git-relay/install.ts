/**
 * `bun run git-relay:install` (`install-cli.ts`): run the git relay as a
 * LaunchAgent on the Mac that holds the GitHub login.
 *
 * In order:
 *  1. Reads the config: the file `--config` names, else the installed one at
 *     `~/.config/claude-workspaces/git-relay.json`, which the GitHub proxy
 *     reads too. It is checked as the relay will check it, Keychain entries
 *     included, so an install never loads a relay that refuses to start.
 *  2. Makes each project's two secrets if it has none yet
 *     (`packages/server/src/git-relay/config.ts`), and says which file holds
 *     the key's SHA-256, which is what the project machine is given. No
 *     secret value is printed.
 *  3. Writes the config and the LaunchAgent when they changed, loads or
 *     restarts it, and checks it logged `running: N project(s)`
 *     (`../relay-install/install.ts`).
 *
 * It never touches the GitHub proxy, its LaunchAgent or a project machine.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { GIT_RELAY_LABEL, RELAY_AGENTS } from '../../packages/server/src/deploy-relays.ts';
import {
  GIT_RELAY_CONFIG,
  GIT_RELAY_SECRETS,
  ensureProjectSecrets,
  parseGitRelayConfig,
} from '../../packages/server/src/git-relay/config.ts';
import {
  type RelayInstallIo,
  type RelayInstallOptions,
  relayPlist,
  runRelayInstall,
} from '../relay-install/install.ts';

export interface GitRelayInstallOptions extends RelayInstallOptions {
  /** The config to install; absent, the installed copy is reused. */
  config?: string;
}

export interface GitRelayInstallIo extends RelayInstallIo {
  /** Throws when the Keychain has no such entry; the value is not kept. */
  secret: (service: string) => string;
}

export function gitRelayPaths(home: string) {
  const support = join(home, 'Library', 'Application Support', 'claude-workspaces');
  const dir = join(support, 'git-relay');
  return {
    config: join(home, GIT_RELAY_CONFIG),
    secrets: join(home, GIT_RELAY_SECRETS),
    state: join(dir, 'state'),
    log: join(dir, 'git-relay.log'),
    pending: join(dir, 'restart-pending'),
    plist: join(home, 'Library', 'LaunchAgents', `${GIT_RELAY_LABEL}.plist`),
    bun: join(support, 'bin', 'bun'),
    repo: join(support, 'repo'),
  };
}

/** The port the GitHub proxy listens on: `gitProxyPort` in the leads' config, or 8793. */
function gitProxyPort(home: string): number {
  const path = join(home, '.config/claude-workspaces/lead-sandbox.json');
  if (!existsSync(path)) return 8793;
  const port = (JSON.parse(readFileSync(path, 'utf8')) as { gitProxyPort?: unknown }).gitProxyPort;
  return typeof port === 'number' ? port : 8793;
}

export async function runGitRelayInstall(
  opts: GitRelayInstallOptions,
  io: GitRelayInstallIo,
): Promise<number> {
  const paths = gitRelayPaths(io.home);
  const source = opts.config ?? paths.config;
  if (!existsSync(source)) throw new Error(`${source} does not exist: pass --config <file>`);
  const configText = readFileSync(source, 'utf8');
  const projects = parseGitRelayConfig(configText);
  if ('error' in projects) throw new Error(`refusing ${source}: ${projects.error}`);
  for (const p of projects) if (p.serviceToken) io.secret(p.serviceToken.secretService);
  if (!opts.dryRun) {
    for (const p of projects) {
      const dir = ensureProjectSecrets(paths.secrets, p.name);
      io.out(`[git-relay:install] ${p.name}: its server needs ${join(dir, 'board-key.sha256')}`);
    }
  }
  const entry = RELAY_AGENTS.find((a) => a.id === 'git-relay')?.entry ?? '';
  const env = {
    HOME: io.home,
    CW_GIT_RELAY_CONFIG: paths.config,
    CW_GIT_RELAY_SECRETS: paths.secrets,
    CW_GIT_RELAY_STATE: paths.state,
    CW_GIT_PROXY_URL: `http://127.0.0.1:${gitProxyPort(io.home)}`,
  };
  return runRelayInstall(
    {
      name: 'git-relay',
      label: GIT_RELAY_LABEL,
      paths,
      configText,
      plistText: relayPlist(GIT_RELAY_LABEL, entry, env, paths),
      want: `running: ${projects.length} project(s)`,
    },
    opts,
    io,
  );
}
