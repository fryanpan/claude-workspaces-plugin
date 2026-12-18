/**
 * Project machines' tokens for the GitHub proxy.
 *
 * A project off this Mac reaches GitHub through the git relay
 * (`packages/server/src/git-relay/`), which runs here, holds no login, and
 * sends the proxy that project's own token. The repo list behind the token
 * is the relay's config, `git-relay.json`, read on every request: a repo
 * taken out of it is refused from the next request, with no restart. A config
 * that does not parse, or that others can write, gives no project anything.
 *
 * Each comes back marked `remote`, which the git proxy holds to a stricter
 * push rule (`git-proxy-server.ts`), and with no projects of its own, so
 * `cw-worktree` finds nothing to make a worktree in.
 */
import { existsSync } from 'node:fs';
import { loadGitRelayConfig, readProjectSecret } from '../packages/server/src/git-relay/config.ts';
import type { ProxyLead } from './git-proxy-lead.ts';

export function readProjectTokens(
  config: string,
  secrets: string,
  say: (line: string) => void,
): Map<string, ProxyLead> {
  const out = new Map<string, ProxyLead>();
  if (!existsSync(config)) return out;
  const projects = loadGitRelayConfig(config);
  if ('error' in projects) {
    say(`git-relay config refused, so no project machine is served: ${projects.error}`);
    return out;
  }
  for (const p of projects) {
    const token = readProjectSecret(secrets, p.name, 'token');
    if (!token) continue;
    out.set(token, {
      name: `project ${p.name}`,
      repos: new Set(p.repos.map((r) => r.repo.toLowerCase())),
      gh: true,
      projects: [],
      remote: true,
    });
  }
  return out;
}
