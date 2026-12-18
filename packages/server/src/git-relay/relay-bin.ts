#!/usr/bin/env bun
/**
 * The git relay's process, run on the Mac beside the GitHub proxy.
 *
 *   bun packages/server/src/git-relay/relay-bin.ts
 *
 * `CW_GIT_RELAY_CONFIG` names the config (default
 * `~/.config/claude-workspaces/git-relay.json`), `CW_GIT_RELAY_STATE` where
 * its repositories go. Each project's board key is read once, at start, and
 * each Access secret from the Keychain; the repo rules and the proxy token
 * are read for each job. A refused config stops the process: the relay never
 * starts on part of a file.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { configuredHostFetch, localSocketFetch } from '../outbound-fetch.ts';
import { readKeychainPassword } from '../share/keychain.ts';
import {
  GIT_RELAY_CONFIG,
  GIT_RELAY_SECRETS,
  loadGitRelayConfig,
  readProjectSecret,
} from './config.ts';
import { JobRunner } from './jobs.ts';
import { runGitRelay } from './relay.ts';

function fail(line: string): never {
  console.error(`[git-relay] refusing to start: ${line}`);
  process.exit(1);
}

const env = process.env;
// `/usr/bin/git` would otherwise take its real binary from an Xcode cache a
// lead can write (lead-tree-containment.md).
env.xcrun_nocache = '1';
const home = homedir();
const configPath = env.CW_GIT_RELAY_CONFIG?.trim() || join(home, GIT_RELAY_CONFIG);
const secrets = env.CW_GIT_RELAY_SECRETS?.trim() || join(home, GIT_RELAY_SECRETS);
const state =
  env.CW_GIT_RELAY_STATE?.trim() ||
  join(home, 'Library', 'Application Support', 'claude-workspaces', 'git-relay', 'state');
// The GitHub proxy's two addresses (`scripts/git-proxy.ts`).
const proxyUrl = env.CW_GIT_PROXY_URL?.trim() || 'http://127.0.0.1:8793';
const ghSocket =
  env.CW_GH_PROXY_SOCKET?.trim() || `/private/tmp/cw-${process.getuid?.()}-gh/api.sock`;

const projects = loadGitRelayConfig(configPath);
if ('error' in projects) fail(projects.error);
const boards = projects.map((project) => {
  const key = readProjectSecret(secrets, project.name, 'board-key');
  if (!key) fail(`${project.name} has no board-key under ${secrets}`);
  let accessSecret: string | null = null;
  if (project.serviceToken) {
    try {
      accessSecret = readKeychainPassword(project.serviceToken.secretService).trim();
    } catch {
      fail(`${project.name}: no Keychain entry ${project.serviceToken.secretService}`);
    }
  }
  const jobs = new JobRunner({
    dir: join(state, project.name),
    proxyUrl,
    api: localSocketFetch(ghSocket),
    token: () => readProjectSecret(secrets, project.name, 'token'),
    rules: () => {
      const now = loadGitRelayConfig(configPath);
      if ('error' in now) return null;
      return now.find((p) => p.name === project.name)?.repos ?? [];
    },
  });
  return { project, key, accessSecret, jobs };
});

const stop = new AbortController();
for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => stop.abort());
console.error(`[git-relay] running: ${boards.length} project(s)`);
await Promise.all(
  boards.map((board) =>
    runGitRelay({ board, fetch: configuredHostFetch([board.project.baseUrl]) }, stop.signal),
  ),
);
// With no project there is nothing to poll; stay up rather than be restarted.
if (boards.length === 0) {
  const idle = setInterval(() => undefined, 60_000);
  await new Promise((resolve) => stop.signal.addEventListener('abort', resolve));
  clearInterval(idle);
}
process.exit(0);
