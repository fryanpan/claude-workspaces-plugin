/**
 * What a project machine's walls are set to, read ON the machine by
 * `wall-probe.ts machine` for the daily wall report (`wall-drift.ts` judges
 * it on the Mac).
 *
 * Reads only, as root over `fly ssh console`:
 *
 *   the running board server's settings that decide who it admits
 *     (`SERVER_KEYS`, from its /proc environ; no other variable is kept).
 *     The server is the process run as `cw` whose parent is the root
 *     supervisor (`entrypoint.sh` under tini), never one picked by its
 *     command line, which any user can copy (wall L4)
 *   whether the board's own sign-in is on there, as the server itself reads
 *     its settings (`signInFacts`): the mode and the address, never the client
 *   the repos that server holds a write deploy key for, by name, never a key
 *   how cloudflared runs: `run` with the named tunnel's remote ingress, or a
 *     quick tunnel
 *   the machine's login users and their uids, for the loopback uid policy
 *   `git-push.json`'s rules, parsed the way the server parses them
 *   the PUBLIC half of the lead's deploy key (`ssh-keygen -y`), so the Mac
 *     can find it on GitHub and read its read-only flag
 *   which GitHub repos the lead's clones point at, from their `.git/config`
 *     text (no git runs here)
 *   which listed Claude token the machine's lead is set to, by LABEL alone,
 *     from the `CW_LEAD_TOKEN_ORG` marker in root's environment (the deploy
 *     sets it; the lead cannot write it), and whether Remote Control is on:
 *     `CW_LEAD_REMOTE_CONTROL=1` there; any process run with
 *     `--remote-control`, `--rc` or a `remote-control` subcommand; or a
 *     process of the lead's carrying `CLAUDE_CODE_BRIDGE_SESSION_ID`, which
 *     Claude Code sets for what a bridged session runs, so a session turned
 *     on from inside with `/remote-control` shows too
 *
 * The settings carried back are addresses, hostnames, audiences and uids: no
 * token, key or password. The report compares them and prints none.
 */
import { join } from 'node:path';
import { PUSH_KEYS_ENV, parsePushKeys } from '../../packages/server/src/git-push/credential.ts';
import { parsePolicy, proxyHashes } from '../../packages/server/src/git-push/policy.ts';
import {
  type SignInMode,
  signInFromEnv,
} from '../../packages/server/src/middleware/signin-door.ts';
import { TOKEN_LABEL } from './lead-usage.ts';

export const SERVER_KEYS = [
  'CW_OWNER_EMAIL',
  'CW_PUBLIC_BASE_URL',
  'CF_ACCESS_TEAM_DOMAIN',
  'CF_ACCESS_AUD',
  'CF_ACCESS_HOST_AUDS',
  'CW_PROXIED_TRUSTED_HOSTS',
  'CW_PROXIED_TRUSTED_EMAILS',
  'CW_LOOPBACK_SKIPS_ACCESS',
  'CW_LOOPBACK_ALLOWED_UIDS',
  'CW_LOOPBACK_EDGE_UIDS',
] as const;
export type ServerKey = (typeof SERVER_KEYS)[number];

/** The board's own sign-in (`CW_SIGNIN`), as the server reads its settings. */
export type SignInFacts =
  | { state: 'off' }
  | { state: 'refused' }
  | { state: 'on'; mode: SignInMode; origin: string };

export interface MachineFacts {
  /** The server's settings, by name; null when no server process was found. */
  server: Partial<Record<ServerKey, string>> | null;
  /** Absent with no server process, and from a probe older than this field. */
  signIn?: SignInFacts;
  /**
   * The repos the server holds a write deploy key for, lower-cased; null when
   * they could not be read. Absent from a probe older than this field.
   */
  pushKeyRepos?: string[] | null;
  cloudflared: 'named' | 'quick' | 'none';
  users: Array<{ name: string; uid: number }>;
  gitPush:
    | { state: 'absent' | 'unparseable'; rules: []; relayed?: undefined }
    | {
        state: 'ok';
        rules: Array<{ board: string; repo: string; approval: boolean }>;
        /** Boards whose other repos the Mac's git relay holds; absent when none. */
        relayed?: string[];
      };
  /** `<type> <base64>` of the lead's deploy key, or null when it has none. */
  deployKey: string | null;
  /** `owner/name` of each GitHub repo a clone of the lead's points at. */
  repos: string[];
  /**
   * The lead's sign-in by label ("" for the org's own approval, null for none
   * set), and whether Remote Control is on. Absent from a probe older than
   * this field.
   */
  lead?: { tokenLabel: string | null; remoteControl: boolean };
}

export interface Proc {
  pid: number;
  /** The parent's pid, from /proc/<pid>/status. */
  ppid: number;
  /** The real uid, from /proc/<pid>/status. */
  uid: number;
  cmdline: string[];
  /** The process's environment; read lazily, so only the server's and the lead's are opened. */
  environ: () => Record<string, string>;
}

export interface FactsIo {
  procs: () => Proc[];
  /** A file's text, or null when it is not there. */
  read: (path: string) => string | null;
  /** The lead's two settings from root's environment, as Fly set them. */
  leadEnv: () => { CW_LEAD_TOKEN_ORG?: string; CW_LEAD_REMOTE_CONTROL?: string };
  /** The full paths of the folders directly inside `path`. */
  dirs: (path: string) => string[];
  /** The public half of a private key file, or null. */
  publicKey: (path: string) => string | null;
}

export const PATHS = {
  data: '/data/cw',
  leadKey: '/home/lead/.ssh/github_deploy_key',
  leadWork: '/data/lead/work',
};

const GITHUB_URL =
  /url\s*=\s*(?:git@github\.com:|ssh:\/\/git@github\.com\/|https:\/\/github\.com\/)([A-Za-z0-9-]+\/[A-Za-z0-9._-]+?)(?:\.git)?\s*$/gm;

/** The GitHub repos one `.git/config` names. */
export function githubRepos(config: string): string[] {
  return [...config.matchAll(GITHUB_URL)].map((m) => m[1] ?? '').filter(Boolean);
}

/** Login users: uid 1000 and up, below `nobody`. */
export function loginUsers(passwd: string): Array<{ name: string; uid: number }> {
  return passwd
    .split('\n')
    .map((l) => l.split(':'))
    .filter((f) => f.length >= 3)
    .map((f) => ({ name: f[0] ?? '', uid: Number(f[2]) }))
    .filter((u) => Number.isInteger(u.uid) && u.uid >= 1000 && u.uid < 65534);
}

/**
 * The label in a `CW_LEAD_TOKEN_ORG` marker: `listed:<label>:<digest>` for a
 * listed token, "" for an org name (a sign-in made by the org's own
 * approval), null for none. The digest is of the sign-in, so it never leaves.
 */
export function markerLabel(marker: string | undefined): string | null {
  if (marker === undefined || marker === '') return null;
  if (!marker.startsWith('listed:')) return '';
  const label = marker.split(':')[1] ?? '';
  return TOKEN_LABEL.test(label) ? label : '(not a label)';
}

/** The parent pid and real uid in a /proc/<pid>/status; NaN for one it lacks. */
export function statusIds(status: string): { ppid: number; uid: number } {
  const field = (name: string) => Number(new RegExp(`^${name}:\\s*(\\d+)`, 'm').exec(status)?.[1]);
  return { ppid: field('PPid'), uid: field('Uid') };
}

/**
 * bash running entrypoint.sh, as root. Its shebang runs it as
 * `bash <path>`; tini, its parent, carries the path too, but later.
 */
const isSupervisorCmd = (p: Proc) =>
  p.uid === 0 &&
  /(^|\/)bash$/.test(p.cmdline[0] ?? '') &&
  (p.cmdline[1] ?? '').endsWith('/entrypoint.sh');

/**
 * The board server: run as `cw`, its parent the root supervisor. The
 * supervisor's subshells share its command line, so the supervisor is the
 * one whose own parent is not one of them. Another user's process, or one of
 * cw's started by anything else, is never taken for it, whatever it is named.
 */
export function findServer(procs: readonly Proc[], cwUid: number | undefined): Proc | undefined {
  if (cwUid === undefined) return undefined;
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const top = new Set(
    procs
      .filter((p) => isSupervisorCmd(p))
      .filter((p) => {
        const parent = byPid.get(p.ppid);
        return !(parent && isSupervisorCmd(parent));
      })
      .map((p) => p.pid),
  );
  const found = procs.filter((p) => p.uid === cwUid && top.has(p.ppid));
  return found.length === 1
    ? found[0]
    : found.find((p) => p.cmdline.some((a) => a.endsWith('packages/server/src/bin.ts')));
}

const RC_ARG = /^--(remote-control|rc)(=|$)/;

/** Remote Control on any process's arguments, or in a lead process's environment. */
function remoteControlSeen(procs: readonly Proc[], leadUid: number | undefined): boolean {
  if (procs.some((p) => p.cmdline.some((a) => RC_ARG.test(a) || a === 'remote-control')))
    return true;
  if (leadUid === undefined) return false;
  return procs
    .filter((p) => p.uid === leadUid)
    .some((p) => (p.environ().CLAUDE_CODE_BRIDGE_SESSION_ID ?? '').trim() !== '');
}

/** The board's own sign-in, by the server's own reading of its settings. */
function signInFacts(env: Record<string, string>): SignInFacts {
  const r = signInFromEnv(env);
  // The refusal's text can quote a value, so only the fact of it leaves.
  if ('error' in r) return { state: 'refused' };
  return r.setting
    ? { state: 'on', mode: r.setting.mode, origin: r.setting.origin }
    : { state: 'off' };
}

/** The repos in the push-keys secret, names alone; null when it could not be read. */
function pushKeyRepos(env: Record<string, string>): string[] | null {
  // A process always has some environment, so an empty one was not readable.
  if (Object.keys(env).length === 0) return null;
  const value = env[PUSH_KEYS_ENV]?.trim() ?? '';
  if (value === '') return [];
  const keys = parsePushKeys(value);
  return keys ? [...keys.keys()].sort() : null;
}

export function readFacts(io: FactsIo): MachineFacts {
  const procs = io.procs();
  const users = loginUsers(io.read('/etc/passwd') ?? '');
  const uidOf = (name: string) => users.find((u) => u.name === name)?.uid;
  const server = findServer(procs, uidOf('cw'));
  let settings: MachineFacts['server'] = null;
  let signIn: SignInFacts | undefined;
  let keyRepos: string[] | null = null;
  if (server) {
    const env = server.environ();
    settings = {};
    for (const k of SERVER_KEYS) if (env[k] !== undefined) settings[k] = env[k];
    signIn = signInFacts(env);
    keyRepos = pushKeyRepos(env);
  }
  const tunnel = procs.find((p) => (p.cmdline[0] ?? '').endsWith('cloudflared'));
  const cloudflared = !tunnel
    ? 'none'
    : tunnel.cmdline.includes('--url')
      ? 'quick'
      : tunnel.cmdline.includes('run')
        ? 'named'
        : 'none';

  const policyText = io.read(join(PATHS.data, 'git-push.json'));
  let gitPush: MachineFacts['gitPush'] = { state: 'absent', rules: [] };
  if (policyText !== null) {
    const parsed = parsePolicy(policyText);
    const relayed = [...proxyHashes(policyText).keys()];
    gitPush = parsed
      ? {
          state: 'ok',
          rules: [...parsed].flatMap(([board, rules]) =>
            rules.map((r) => ({ board, repo: r.repo, approval: r.approval })),
          ),
          ...(relayed.length > 0 ? { relayed } : {}),
        }
      : { state: 'unparseable', rules: [] };
  }

  const pub = io.publicKey(PATHS.leadKey);
  const deployKey = pub ? pub.trim().split(/\s+/).slice(0, 2).join(' ') : null;

  const repos = new Set<string>();
  for (const dir of [PATHS.leadWork, ...io.dirs(PATHS.leadWork)]) {
    const config = io.read(join(dir, '.git', 'config'));
    if (config) for (const r of githubRepos(config)) repos.add(r);
  }

  return {
    server: settings,
    ...(signIn ? { signIn } : {}),
    pushKeyRepos: keyRepos,
    cloudflared,
    users,
    gitPush,
    deployKey,
    repos: [...repos].sort(),
    lead: (() => {
      const env = io.leadEnv();
      return {
        tokenLabel: markerLabel(env.CW_LEAD_TOKEN_ORG),
        remoteControl:
          env.CW_LEAD_REMOTE_CONTROL === '1' || remoteControlSeen(procs, uidOf('lead')),
      };
    })(),
  };
}
