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
import { existsSync, readFileSync } from 'node:fs';
import {
  type SecretReader,
  parseGithubRelayConfig,
} from '../../packages/server/src/github-relay/relay-config.ts';
import {
  type RelayInstallIo,
  type RelayInstallOptions,
  runRelayInstall,
} from '../relay-install/install.ts';
import { GITHUB_RELAY_LABEL, githubRelayPaths, githubRelayPlist } from './install-plan.ts';

export interface GithubRelayInstallOptions extends RelayInstallOptions {
  /** The config to install; absent, the installed copy is reused. */
  config?: string;
}

export interface GithubRelayInstallIo extends RelayInstallIo {
  /** One Keychain value; used only to check the config, never shown. */
  secret: SecretReader;
}

export async function runGithubRelayInstall(
  opts: GithubRelayInstallOptions,
  io: GithubRelayInstallIo,
): Promise<number> {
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
  return runRelayInstall(
    {
      name: 'github-relay',
      label: GITHUB_RELAY_LABEL,
      paths,
      configText,
      plistText: githubRelayPlist(paths),
      want: `running: ${parsed.boards.length} board(s)`,
    },
    opts,
    io,
  );
}
