/**
 * The git the push runs, in bare repositories the server owns under
 * `<dataDir>/git-push/` (`run.ts` says which). Nothing here runs git in a
 * folder a lead can write: the lead's commits arrive as a bundle, which git
 * reads as objects and refs only.
 *
 * Every call takes `git-hardening.ts`'s arguments and environment (no system
 * or global config, no inherited `GIT_*`), and the calls that reach upstream
 * allow one protocol, the remote's own. The credential is in neither git's
 * arguments nor its environment: on the Mac a walled lead runs as the same
 * user and `ps eww` prints both for every process. It goes in a mode-600
 * config file under the data dir, which the lead cannot read, named by
 * `GIT_CONFIG_GLOBAL` for that one call and removed when it returns. A token
 * is an `http.<url>.extraheader` there. A deploy key is a mode-600 key file
 * beside it, which the config's `core.sshCommand` names; that ssh reads no
 * config, uses no agent and no other key, and trusts only the pinned host
 * keys (`/etc/ssh/ssh_known_hosts` on a project machine, from the image).
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { serverGit } from '../git-binary.ts';
import { hardenedGitArgs, hardenedGitEnv } from '../git-hardening.ts';
import type { PushAuth } from './credential.ts';

export interface GitCall {
  args: string[];
  env: Record<string, string>;
  /** When to kill it; `GIT_TIMEOUT_MS` if absent. */
  timeoutMs?: number;
}

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs git. Injected so a test can record every call; the default is real git. */
export type GitRunner = (call: GitCall) => Promise<GitResult>;

const GIT_TIMEOUT_MS = 120_000;
/** A repo's first fetch is the whole of it. */
const FETCH_TIMEOUT_MS = 480_000;
/** The most output one call may produce: it is read into memory, and a lead's commits shape it. */
export const MAX_GIT_OUTPUT = 16 * 1024 * 1024;

export const realGit: GitRunner = async ({ args, env, timeoutMs = GIT_TIMEOUT_MS }) => {
  const proc = Bun.spawn([serverGit(), ...args], {
    env,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  // Past the cap git is killed and the call has failed, however it exits.
  let over = false;
  const read = async (from: ReadableStream<Uint8Array<ArrayBuffer>>) => {
    const parts: Uint8Array[] = [];
    let size = 0;
    const reader = from.getReader();
    for (;;) {
      const { done, value: part } = await reader.read();
      if (done) break;
      size += part.byteLength;
      if (size > MAX_GIT_OUTPUT) {
        over = true;
        proc.kill();
        await reader.cancel().catch(() => undefined);
        break;
      }
      parts.push(part);
    }
    return Buffer.concat(parts).toString('utf8');
  };
  try {
    const [stdout, stderr] = await Promise.all([read(proc.stdout), read(proc.stderr)]);
    const code = await proc.exited;
    return { code: over ? 1 : code, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
};

/** The `Authorization` header GitHub takes for a token over https. */
export function basicAuthHeader(token: string): string {
  return `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
}

/** `text` with the credential replaced: a token and its header form, or each line of a key. */
export function redact(text: string, auth: PushAuth | string | null): string {
  if (!auth) return text;
  const a: PushAuth = typeof auth === 'string' ? { kind: 'token', token: auth } : auth;
  if (a.kind === 'ssh-key') {
    let out = text;
    for (const line of a.key.split('\n')) {
      if (line.length >= 16 && !line.startsWith('-----'))
        out = out.split(line).join('[credential]');
    }
    return out;
  }
  const header = basicAuthHeader(a.token).slice('Authorization: Basic '.length);
  return text.split(a.token).join('[credential]').split(header).join('[credential]');
}

/** Where ssh finds GitHub's host keys on a project machine (the image pins them). */
export const PINNED_KNOWN_HOSTS = '/etc/ssh/ssh_known_hosts';

export interface Upstream {
  url: string;
  auth: PushAuth;
  /** The only host keys ssh trusts for a deploy key. Default `PINNED_KNOWN_HOSTS`. */
  knownHosts?: string;
}

/**
 * The scheme git may use for `url` with this credential, or null: https
 * carries a token, ssh a deploy key, and `file` (tests' local upstreams)
 * either. Plain http carries a token to 127.0.0.1 and nowhere else: it is
 * how the Mac's git relay reaches the GitHub proxy beside it.
 */
function schemeOf(url: string, auth: PushAuth): string | null {
  if (/^http:\/\/127\.0\.0\.1:\d+\//.test(url)) return auth.kind === 'token' ? 'http' : null;
  const m = /^(https|ssh|file):\/\//.exec(url);
  const scheme = m?.[1] ?? null;
  if (scheme === 'https' && auth.kind !== 'token') return null;
  if (scheme === 'ssh' && auth.kind !== 'ssh-key') return null;
  return scheme;
}

/** A path a config value and ssh's command line both carry unchanged in single quotes. */
const SAFE_PATH = /^[^'\n\\"#;]+$/;

/**
 * A git config file that sends `upstream`'s credential to its URL only: a
 * token as a header for that URL, a deploy key through an ssh that reads
 * nothing but `keyFile` and the pinned host keys.
 */
function authConfig(upstream: Upstream, keyFile: string): string | null {
  if (upstream.auth.kind === 'token') {
    const url = upstream.url.replace(/[\\"]/g, '\\$&');
    return `[http "${url}"]\n\textraheader = ${basicAuthHeader(upstream.auth.token)}\n`;
  }
  const known = upstream.knownHosts ?? PINNED_KNOWN_HOSTS;
  if (!SAFE_PATH.test(keyFile) || !SAFE_PATH.test(known)) return null;
  const ssh = [
    'ssh -F /dev/null',
    `-i '${keyFile}'`,
    '-o IdentitiesOnly=yes',
    '-o IdentityAgent=none',
    '-o BatchMode=yes',
    '-o StrictHostKeyChecking=yes',
    `-o UserKnownHostsFile='${known}'`,
    `-o GlobalKnownHostsFile='${known}'`,
  ].join(' ');
  return `[core]\n\tsshCommand = ${ssh}\n`;
}

export class ScratchRepo {
  /**
   * @param authDir where a call that reaches upstream writes its credential
   *   file: under the data dir, mode 700, never readable by a lead.
   */
  constructor(
    readonly gitDir: string,
    private readonly run: GitRunner,
    private readonly authDir: string,
  ) {}

  private env(authFile?: string): Record<string, string> {
    const env = hardenedGitEnv();
    env.GIT_TERMINAL_PROMPT = '0';
    if (authFile) env.GIT_CONFIG_GLOBAL = authFile;
    return env;
  }

  /** git with this repo, hardened; `upstream` adds the credential and one protocol. */
  async git(args: string[], upstream?: Upstream, timeoutMs?: number): Promise<GitResult> {
    if (!upstream) {
      return this.run({
        args: hardenedGitArgs([`--git-dir=${this.gitDir}`, ...args]),
        env: this.env(),
      });
    }
    const scheme = schemeOf(upstream.url, upstream.auth);
    if (!scheme) return { code: 128, stdout: '', stderr: 'remote scheme not allowed' };
    mkdirSync(this.authDir, { recursive: true, mode: 0o700 });
    const name = randomBytes(12).toString('hex');
    const authFile = join(this.authDir, `${name}.gitconfig`);
    const keyFile = join(this.authDir, `${name}.key`);
    const config = authConfig(upstream, keyFile);
    if (config === null) return { code: 128, stdout: '', stderr: 'credential path not allowed' };
    try {
      if (upstream.auth.kind === 'ssh-key') {
        writeFileSync(keyFile, upstream.auth.key, { mode: 0o600 });
      }
      writeFileSync(authFile, config, { mode: 0o600 });
      return await this.run({
        args: hardenedGitArgs([
          '-c',
          'protocol.allow=never',
          '-c',
          `protocol.${scheme}.allow=always`,
          `--git-dir=${this.gitDir}`,
          ...args,
        ]),
        env: this.env(authFile),
        ...(timeoutMs ? { timeoutMs } : {}),
      });
    } finally {
      rmSync(authFile, { force: true });
      rmSync(keyFile, { force: true });
    }
  }

  async ensure(): Promise<boolean> {
    if (existsSync(this.gitDir)) return true;
    mkdirSync(this.gitDir, { recursive: true, mode: 0o700 });
    const r = await this.run({
      args: hardenedGitArgs(['init', '--bare', '--quiet', this.gitDir]),
      env: this.env(),
    });
    return r.code === 0;
  }

  /** Read objects from `other` too, so a fetch here finds what it holds. */
  borrowObjectsFrom(other: ScratchRepo): void {
    const info = join(this.gitDir, 'objects', 'info');
    mkdirSync(info, { recursive: true });
    writeFileSync(join(info, 'alternates'), `${join(other.gitDir, 'objects')}\n`);
  }

  /** The sha `ref` names here, or null. */
  async revParse(ref: string): Promise<string | null> {
    const r = await this.git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    const sha = r.stdout.trim();
    return r.code === 0 && /^[0-9a-f]{40}$/.test(sha) ? sha : null;
  }

  /**
   * Upstream's default branch and the tip of `branch` there (null when the
   * branch does not exist yet), or why upstream could not be read. With no
   * `branch`, the tip is the default branch's.
   */
  async upstreamState(
    upstream: Upstream,
    branch?: string,
  ): Promise<{ defaultBranch: string; tip: string | null } | { error: string }> {
    const r = await this.git(
      ['ls-remote', '--symref', upstream.url, 'HEAD', ...(branch ? [`refs/heads/${branch}`] : [])],
      upstream,
    );
    if (r.code !== 0) return { error: lastLine(r.stderr) };
    const head = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(r.stdout);
    if (!head?.[1]) return { error: 'upstream names no default branch' };
    const ref = branch ? `refs/heads/${escape(branch)}` : 'HEAD';
    const tip = new RegExp(`^([0-9a-f]{40})\\t${ref}$`, 'm').exec(r.stdout);
    return { defaultBranch: head[1], tip: tip?.[1] ?? null };
  }

  /** Fetch upstream's `branch` into `refs/up/<branch>` here. */
  async fetchUpstream(upstream: Upstream, branch: string): Promise<GitResult> {
    return this.git(
      ['fetch', '--quiet', '--no-tags', upstream.url, `+refs/heads/${branch}:refs/up/${branch}`],
      upstream,
      FETCH_TIMEOUT_MS,
    );
  }

  /** The refs a bundle carries, as `[sha, ref]` pairs; null for a file that is not one. */
  async bundleHeads(bundle: string): Promise<[string, string][] | null> {
    const r = await this.git(['bundle', 'list-heads', bundle]);
    if (r.code !== 0) return null;
    const out: [string, string][] = [];
    for (const line of r.stdout.split('\n')) {
      if (!line.trim()) continue;
      const m = /^([0-9a-f]{40}) (\S+)$/.exec(line);
      if (!m?.[1] || !m[2]) return null;
      out.push([m[1], m[2]]);
    }
    return out;
  }

  /** Whether every commit the bundle builds on is already here (or borrowed). */
  async bundleApplies(bundle: string): Promise<boolean> {
    return (await this.git(['bundle', 'verify', '--quiet', bundle])).code === 0;
  }

  /** Bring the bundle's `ref` in as `refs/incoming/<id>`. */
  async fetchBundle(bundle: string, ref: string, id: string): Promise<boolean> {
    const r = await this.git([
      'fetch',
      '--quiet',
      '--no-tags',
      bundle,
      `+${ref}:refs/incoming/${id}`,
    ]);
    return r.code === 0;
  }

  /** Write `refs/heads/<branch>` at `sha`, less what `have` reaches, to `file`. */
  async createBundle(file: string, branch: string, sha: string, have: string[]): Promise<boolean> {
    const ref = `refs/heads/${branch}`;
    if ((await this.git(['update-ref', ref, sha])).code !== 0) return false;
    const args = ['bundle', 'create', '--quiet', file, ref, ...have.map((h) => `^${h}`)];
    return (await this.git(args)).code === 0;
  }

  async isAncestor(older: string, newer: string): Promise<boolean> {
    return (await this.git(['merge-base', '--is-ancestor', older, newer])).code === 0;
  }

  /** Commit subjects in `base..tip`, newest first, at most `max`. */
  async subjects(base: string | null, tip: string, max: number): Promise<string[]> {
    const range = base ? `${base}..${tip}` : tip;
    const r = await this.git(['log', '--format=%s', `--max-count=${max}`, range]);
    return r.code === 0 ? r.stdout.split('\n').filter(Boolean) : [];
  }

  /** Push `sha` to `refs/heads/<branch>`: no `+`, no `--force`, so upstream
   *  refuses anything but a fast-forward or a new branch. */
  async push(upstream: Upstream, sha: string, branch: string): Promise<GitResult> {
    return this.git(
      ['push', '--porcelain', '--no-verify', upstream.url, `${sha}:refs/heads/${branch}`],
      upstream,
    );
  }
}

function lastLine(text: string): string {
  const lines = text.trim().split('\n');
  return (lines[lines.length - 1] ?? '').slice(0, 300);
}

function escape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}
