/**
 * The git relay's config, and the two secrets each project has on this Mac.
 *
 * `~/.config/claude-workspaces/git-relay.json`, beside `lead-sandbox.json`:
 *
 * ```json
 * {"projects": {"<name>": {
 *    "baseUrl": "https://<project>-workspaces.<zone>",
 *    "workspaceId": "<the board's id on that server>",
 *    "serviceToken": {"clientId": "<…>.access", "secretService": "<Keychain service>"},
 *    "repos": [{"repo": "<owner>/<repo>", "approval": true, "workflowApprovers": "editors"}]}}}
 * ```
 *
 * `repos` is the only list of repos a project can reach, because the project
 * machine is the less trusted end: nothing a project server sends can add to
 * it or say a push was not one that waits. `approval` and
 * `workflowApprovers` mean what they mean in `git-push/policy.ts`.
 * `"accessInFront": false` in place of `serviceToken` says the server signs
 * people in itself, so there is no Cloudflare Access to pass.
 *
 * Two processes read it. The relay (`relay-bin.ts`) reads the servers at
 * start and the repo rules again for each job. The GitHub proxy
 * (`scripts/git-proxy.ts`) reads it on every request, for which repos each
 * project's token answers. A file that does not parse allows nothing.
 *
 * The file holds no secret. Each project has two, as mode-600 files under
 * `git-relay/<name>/`: `token`, which the proxy maps to the project, and
 * `board-key`, which the relay shows the project's server. Neither leaves
 * this Mac except the key, in the relay's own requests to that server, which
 * stores only its SHA-256 (`board-key.sha256` here).
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { type RepoRule, parsePolicy } from '../git-push/policy.ts';

export interface RelayProject {
  name: string;
  /** A bare origin, no trailing slash. */
  baseUrl: string;
  workspaceId: string;
  serviceToken: { clientId: string; secretService: string } | null;
  repos: RepoRule[];
}

export const GIT_RELAY_CONFIG = '.config/claude-workspaces/git-relay.json';
export const GIT_RELAY_SECRETS = '.config/claude-workspaces/git-relay';

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const BOARD_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SERVICE = /^[A-Za-z0-9._-]{1,128}$/;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

function originOf(raw: unknown, what: string): string {
  if (typeof raw !== 'string' || !URL.canParse(raw)) throw new Error(`${what} must be a URL`);
  const url = new URL(raw);
  if (url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
    throw new Error(`${what} must be a bare origin`);
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) {
    throw new Error(`${what} must be https unless it is on a loopback host`);
  }
  return url.origin;
}

function parseProject(name: string, raw: unknown): RelayProject {
  if (!NAME.test(name)) throw new Error(`project "${name.slice(0, 40)}" is not a project name`);
  const r = (raw ?? {}) as Record<string, unknown>;
  const baseUrl = originOf(r.baseUrl, `${name}.baseUrl`);
  if (typeof r.workspaceId !== 'string' || !BOARD_ID.test(r.workspaceId)) {
    throw new Error(`${name}.workspaceId is not a board id`);
  }
  let serviceToken: RelayProject['serviceToken'] = null;
  if (r.serviceToken !== undefined) {
    const t = (r.serviceToken ?? {}) as Record<string, unknown>;
    if (typeof t.clientId !== 'string' || !SERVICE.test(t.clientId)) {
      throw new Error(`${name}.serviceToken.clientId is not a client id`);
    }
    if (typeof t.secretService !== 'string' || !SERVICE.test(t.secretService)) {
      throw new Error(`${name}.serviceToken.secretService must name a Keychain service`);
    }
    serviceToken = { clientId: t.clientId, secretService: t.secretService };
  } else if (r.accessInFront !== false && baseUrl.startsWith('https:')) {
    throw new Error(`${name} needs a serviceToken, or "accessInFront": false`);
  }
  const rules = parsePolicy(JSON.stringify({ boards: { b: { repos: r.repos } } }))?.get('b');
  if (!rules) throw new Error(`${name}.repos must be a list of { "repo": "owner/name" }`);
  return { name, baseUrl, workspaceId: r.workspaceId, serviceToken, repos: rules };
}

/** Every project in the config's text, or why it is refused as a whole. */
export function parseGitRelayConfig(text: string): RelayProject[] | { error: string } {
  try {
    const { projects } = (JSON.parse(text) ?? {}) as { projects?: unknown };
    if (!projects || typeof projects !== 'object' || Array.isArray(projects)) {
      throw new Error('projects must be an object of name → project');
    }
    return Object.entries(projects).map(([name, p]) => parseProject(name, p));
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/** Read and parse the file, refusing one that anyone but its owner can write. */
export function loadGitRelayConfig(path: string): RelayProject[] | { error: string } {
  try {
    if ((statSync(path).mode & 0o022) !== 0) {
      return { error: `${path} is writable by group or others; chmod 600 it` };
    }
    return parseGitRelayConfig(readFileSync(path, 'utf8'));
  } catch {
    return { error: `cannot read ${path}` };
  }
}

export type ProjectSecret = 'token' | 'board-key';

/** A project's secret, or null when it is absent, short, or readable by others. */
export function readProjectSecret(
  secrets: string,
  project: string,
  which: ProjectSecret,
): string | null {
  let fd: number;
  try {
    fd = openSync(join(secrets, project, which), 'r');
  } catch {
    return null;
  }
  try {
    if ((fstatSync(fd).mode & 0o077) !== 0) return null;
    const value = readFileSync(fd, 'utf8').trim();
    return /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
  } finally {
    closeSync(fd);
  }
}

/**
 * Make a project's secrets if it has none yet: 32 random bytes each, mode
 * 600, in a mode 700 folder. An existing one is kept.
 */
export function ensureProjectSecrets(secrets: string, project: string): string {
  const dir = join(secrets, project);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const which of ['token', 'board-key']) {
    const path = join(dir, which);
    if (!existsSync(path))
      writeFileSync(path, randomBytes(32).toString('base64url'), { mode: 0o600, flag: 'wx' });
  }
  const key = readProjectSecret(secrets, project, 'board-key');
  if (!key) throw new Error(`${join(dir, 'board-key')} is not a key this made, or not mode 600`);
  const sha = createHash('sha256').update(key).digest('hex');
  writeFileSync(join(dir, 'board-key.sha256'), `${sha}\n`, { mode: 0o600 });
  return dir;
}
