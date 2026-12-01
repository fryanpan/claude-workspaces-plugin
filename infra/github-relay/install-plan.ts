/**
 * The pure half of `bun run github-relay:install` (`install.ts`): where the
 * install lives and the LaunchAgent that runs the GitHub relay.
 *
 * Everything sits beside prod, on the boot disk: the relay runs
 * `packages/server/src/github-relay/relay-bin.ts` from prod's own checkout
 * with prod's bun, so `POST /api/deploy` moves its code and restarts it
 * (`packages/server/src/deploy-relays.ts`, which owns the label).
 */
import { join } from 'node:path';
import { GITHUB_RELAY_LABEL, RELAY_AGENTS } from '../../packages/server/src/deploy-relays.ts';

export { GITHUB_RELAY_LABEL };

/** The relay's entry point, relative to the checkout. */
export const GITHUB_RELAY_ENTRY = (
  RELAY_AGENTS.find((a) => a.id === 'github-relay') as (typeof RELAY_AGENTS)[number]
).entry;

export interface GithubRelayPaths {
  dir: string;
  /** The config the agent reads (`CW_GITHUB_RELAY_CONFIG`), mode 600. */
  config: string;
  log: string;
  /** Present while a written change still owes the relay a restart. */
  pending: string;
  plist: string;
  bun: string;
  repo: string;
}

export function githubRelayPaths(home: string): GithubRelayPaths {
  const support = join(home, 'Library', 'Application Support', 'claude-workspaces');
  const dir = join(support, 'github-relay');
  return {
    dir,
    config: join(dir, 'github-relay.json'),
    log: join(dir, 'github-relay.log'),
    pending: join(dir, 'restart-pending'),
    plist: join(home, 'Library', 'LaunchAgents', `${GITHUB_RELAY_LABEL}.plist`),
    bun: join(support, 'bin', 'bun'),
    repo: join(support, 'repo'),
  };
}

const xml = (s: string) =>
  s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');

/** The relay's LaunchAgent: `relay-bin.ts` from prod's checkout, started at
 *  load, restarted when it exits, its stderr (the "running" line) in the log. */
export function githubRelayPlist(p: GithubRelayPaths): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${GITHUB_RELAY_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(p.bun)}</string>
    <string>${xml(`${p.repo}/${GITHUB_RELAY_ENTRY}`)}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${xml(p.repo)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>CW_GITHUB_RELAY_CONFIG</key>
    <string>${xml(p.config)}</string>
  </dict>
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
