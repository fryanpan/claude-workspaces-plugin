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
import { relayPlist } from '../relay-install/install.ts';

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

export function githubRelayPlist(p: GithubRelayPaths): string {
  const env = { CW_GITHUB_RELAY_CONFIG: p.config };
  return relayPlist(GITHUB_RELAY_LABEL, GITHUB_RELAY_ENTRY, env, p);
}
