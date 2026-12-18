/**
 * The parts of `ready-probe.ts` that do not run as root.
 *
 * As `lead`: everything in the lead's own folders, its git, and its board's
 * socket. A link the lead planted there reaches only what the lead can read,
 * and git run in its clone can run only what the lead could run itself.
 * As `cw`: the board's loopback REST, which admits no other user
 * (`middleware/loopback-uid-door.ts`).
 *
 * Each role prints one JSON line for the root probe. Nothing here writes a
 * file, and the only request that leaves the machine is the fetch check.
 */
import { spawnSync } from 'node:child_process';
import {
  constants,
  closeSync,
  fstatSync,
  openSync,
  readSync,
  readdirSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import { newestTranscript, tailLines } from './lead-stuck.ts';
import { githubRepos } from './machine-facts.ts';
import {
  type CloneFacts,
  FORBIDDEN_ENV,
  MAX_CLONES,
  type ProbeFacts,
  type Timing,
} from './ready-facts.ts';

const LEAD_ROOT = '/data/lead';
const WORK = join(LEAD_ROOT, 'work');
/** Where the lead's checkouts live: its work folder, and the dev server's. */
const CLONE_ROOTS = [WORK, '/data/dev/work'];
const REQUEST_MS = 30_000;
/** A fetch goes through the Mac to GitHub. Past this it is not known to fail. */
const FETCH_MS = 120_000;
/** The most commits one fetch may name (`MAX_HAVE`, git-push/proxy-jobs.ts). */
const MAX_HAVE = 50;

/** What opens a board event in the transcript, as Claude Code writes it. */
const CHANNEL = /^\s*<channel source="(?:plugin:)?claude-workspaces[:"]/;
/** The line lead.sh types for events the channel did not carry. */
const WAKE = 'New board activity: read each file in ';

const isObj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/** The text a record handed the model: a user turn's, or a queued one's. */
function heard(o: Record<string, unknown>): string[] {
  if (o.type === 'attachment' && isObj(o.attachment)) {
    const { type, prompt } = o.attachment;
    return type === 'queued_command' && typeof prompt === 'string' ? [prompt] : [];
  }
  if (o.type !== 'user' || o.isSidechain === true || !isObj(o.message)) return [];
  const { content } = o.message;
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((b) => (isObj(b) && typeof b.text === 'string' ? [b.text] : []));
}

/** When the session last heard a board event, by each way it can hear one. */
export function lastHeard(lines: readonly string[]): {
  channelAt: number | null;
  wakeAt: number | null;
} {
  const out: { channelAt: number | null; wakeAt: number | null } = {
    channelAt: null,
    wakeAt: null,
  };
  for (const line of lines) {
    let o: unknown;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObj(o) || typeof o.timestamp !== 'string') continue;
    const at = Date.parse(o.timestamp);
    if (!Number.isFinite(at)) continue;
    for (const text of heard(o)) {
      if (CHANNEL.test(text)) out.channelAt = at;
      else if (text.trimStart().startsWith(WAKE)) out.wakeAt = at;
    }
  }
  return out;
}

/** The forbidden names a settings file sets, never their values; null when it does not parse. */
export function settingsEnv(text: string | null): string[] | null {
  if (text === null) return null;
  try {
    const env = (JSON.parse(text) as { env?: unknown } | null)?.env;
    return isObj(env) ? FORBIDDEN_ENV.filter((n) => env[n] !== undefined && env[n] !== '') : [];
  } catch {
    return null;
  }
}

const errorCode = (err: unknown): unknown => (err as { code?: unknown } | null)?.code;

/**
 * A regular file's text, `absent` when there is none, or null when it could
 * not be read whole. Never waits on a pipe.
 */
function readSmall(path: string, max = 256 * 1024): { text: string } | 'absent' | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (err) {
    return errorCode(err) === 'ENOENT' ? 'absent' : null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > max) return null;
    const buf = Buffer.alloc(max);
    return { text: buf.toString('utf8', 0, readSync(fd, buf, 0, max, 0)) };
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

const textOf = (r: ReturnType<typeof readSmall>): string | null =>
  r === null || r === 'absent' ? null : r.text;

/** lead.sh's own words for a running session that takes its events. */
const WELL = new Set([
  'supervisor started',
  'restarted on request',
  'restarted after it was stuck',
  'restarted after the session ended',
  'the owed board wake was typed',
  'the owed board events reached the session',
]);
/** And for one that may not be. Words in neither list are `unknown`. */
const STALLS: Record<string, 'prompt' | 'wake'> = {
  'the development channel prompt was not answered': 'prompt',
  'a board wake is owed and the session is not idle': 'wake',
  'a board wake was typed and has not been answered': 'wake',
  'board events wait on a turn that has not ended': 'wake',
};

type Health = Pick<NonNullable<ProbeFacts['lead']>, 'health' | 'stalled'>;

/** lead-health.json, with its reason as a name and never as text. */
function healthOf(text: string | null): Health {
  let h: unknown;
  try {
    h = JSON.parse(text ?? '');
  } catch {
    return { health: null, stalled: null };
  }
  if (!isObj(h) || (h.state !== 'running' && h.state !== 'down'))
    return { health: null, stalled: null };
  const why = typeof h.why === 'string' ? h.why : '';
  if (h.state === 'down' || WELL.has(why)) return { health: h.state, stalled: null };
  const on = typeof h.at === 'number' && Object.hasOwn(STALLS, why) ? STALLS[why] : undefined;
  return {
    health: h.state,
    stalled: { on: on ?? 'unknown', at: typeof h.at === 'number' ? h.at * 1000 : 0 },
  };
}

/** How long the oldest event in the inbox has waited, by its header's time, else the file's. */
function inboxMinutes(path: string, now: number): number | null {
  const st = statSync(path, { throwIfNoEntry: false });
  if (!st || st.size === 0) return null;
  const text = textOf(readSmall(path, 16 * 1024 * 1024)) ?? '';
  const first = Date.parse(/^### (\S+)/.exec(text)?.[1] ?? '');
  const at = Number.isFinite(first) ? Math.min(first, st.mtimeMs) : st.mtimeMs;
  return Math.max(0, (now - at) / 60_000);
}

/**
 * Where the supervisor puts events (lead-wake.ts): not yet decided, not
 * delivered by the channel, and settled. In the order a file moves, so one
 * that moves during the read is still seen.
 */
const EVENT_FOLDERS = ['board-queue', 'board-events', 'board-delivered'];

/**
 * The newest event's file time, over every folder; null when one cannot be
 * listed. It is when the relay wrote the event, or in `board-events` when the
 * supervisor released it, so an event is at least this old.
 */
function newestEvent(root: string): { at: number | null } | null {
  const times: number[] = [];
  for (const folder of EVENT_FOLDERS.map((name) => join(root, name))) {
    try {
      for (const n of readdirSync(folder)) {
        const st = n.endsWith('.md') && statSync(join(folder, n), { throwIfNoEntry: false });
        if (st) times.push(st.mtimeMs);
      }
    } catch (err) {
      if (errorCode(err) !== 'ENOENT') return null;
    }
  }
  return { at: times.length > 0 ? times.reduce((a, b) => Math.max(a, b)) : null };
}

type Cut = NonNullable<ProbeFacts['lead']>['transcript'];

function heardIn(folder: string): ReturnType<typeof lastHeard> & { transcript: Cut } {
  const path = newestTranscript(folder);
  try {
    if (path !== null) {
      const size = statSync(path).size;
      const lines = tailLines(path);
      // tailLines drops the first line only when it did not read from the start.
      const read = lines.reduce((n, l) => n + Buffer.byteLength(l) + 1, -1);
      const transcript = read < size ? 'cut' : 'whole';
      return { ...lastHeard(lines), transcript };
    }
  } catch {
    // Not read, which is said below.
  }
  return { channelAt: null, wakeAt: null, transcript: null };
}

/** The lead's own files: settings, health, inbox, filed events and transcript. */
export function leadFiles(
  now: number,
  home = '/home/lead',
  root = LEAD_ROOT,
): NonNullable<ProbeFacts['lead']> {
  const work = join(root, 'work');
  const set = [join(home, '.claude'), join(work, '.claude')]
    .flatMap((d) => ['settings.json', 'settings.local.json'].map((f) => readSmall(join(d, f))))
    .map((r) => (r === 'absent' ? [] : settingsEnv(textOf(r))));
  return {
    settingsEnv: set.includes(null) ? null : [...new Set(set.flatMap((names) => names ?? []))],
    ...healthOf(textOf(readSmall(join(root, 'lead-health.json'), 4096))),
    inboxMinutes: inboxMinutes(join(root, 'board-inbox.md'), now),
    ...heardIn(join(home, '.claude/projects', work.replace(/[^a-zA-Z0-9]/g, '-'))),
    sent: newestEvent(root),
  };
}

/** A checkout the lead has, with the newest commits it got from GitHub. */
export interface Checkout {
  path: string;
  repo: string | null;
  have: string[];
  /** Null when git would not read it, such as a folder another user owns. */
  empty: boolean | null;
}

const SHA = /^[0-9a-f]{40}$/;

export type GitRun = (
  args: string[],
  ms?: number,
  env?: Record<string, string>,
) => { status: number; out: string; err: string };

/** Git's exit status, or -1 when it did not finish. */
const runGit: GitRun = (args, ms = REQUEST_MS, env = {}) => {
  const r = spawnSync('git', args, {
    encoding: 'utf8',
    timeout: ms,
    maxBuffer: 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', ...env },
  });
  return { status: r.status ?? -1, out: (r.stdout ?? '').trim(), err: r.stderr ?? '' };
};

/**
 * A read of one clone's refs. Git refuses a folder another user owns, as the
 * dev server's is, so this one path is trusted for this one command. Its
 * config may be that user's, so nothing it could start may run: no transport,
 * no lazy fetch, no hook and no file monitor.
 */
const readClone = (git: GitRun, path: string, args: string[]) =>
  git(
    [
      ...['-C', path, '-c', `safe.directory=${path}`],
      ...['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null'],
      ...args,
    ],
    REQUEST_MS,
    { GIT_ALLOW_PROTOCOL: 'none', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' },
  );

function checkout(path: string, git: GitRun): Checkout {
  const config = textOf(readSmall(join(path, '.git', 'config')));
  if (config === null) return { path, repo: null, have: [], empty: null };
  const reads = [
    ...['refs/remotes/origin/HEAD', 'refs/remotes/origin/main', 'HEAD'].map((ref) =>
      readClone(git, path, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]),
    ),
    readClone(git, path, [
      'for-each-ref',
      `--count=${MAX_HAVE}`,
      '--sort=-committerdate',
      '--format=%(objectname)',
      'refs/remotes/origin',
    ]),
  ];
  const shas = reads.flatMap((r) => r.out.split('\n')).filter((s) => SHA.test(s));
  // 1 says the ref is not there. Anything else is git failing.
  const failed = reads.some((r) => r.status !== 0 && r.status !== 1);
  return {
    path,
    repo: githubRepos(config)[0] ?? null,
    have: [...new Set(shas)].slice(0, MAX_HAVE),
    empty: shas.length > 0 ? false : failed ? null : true,
  };
}

/** Whether a folder is a clone. One that cannot be looked into counts, and reads as unread. */
function isClone(path: string): boolean {
  try {
    return statSync(join(path, '.git', 'config')).isFile();
  } catch (err) {
    return errorCode(err) !== 'ENOENT' && errorCode(err) !== 'ENOTDIR';
  }
}

/** Every checkout in the roots, or null when a root cannot be listed or holds too many. */
export function checkouts(
  roots: readonly string[] = CLONE_ROOTS,
  git: GitRun = runGit,
): Checkout[] | null {
  const found: string[] = [];
  for (const root of roots) {
    try {
      const dirs = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory());
      found.push(root, ...dirs.map((d) => join(root, d.name)));
    } catch (err) {
      if (errorCode(err) !== 'ENOENT') return null;
    }
  }
  const clones = found.filter(isClone);
  return clones.length > MAX_CLONES ? null : clones.map((path) => checkout(path, git));
}

export interface FetchAsk {
  path: string;
  repo: string;
  have: string[];
  via: 'relay' | 'key';
}

const GITHUB_URL = /^(git@github\.com:|ssh:\/\/git@github\.com\/|https:\/\/github\.com\/)/;
/** What ssh and git print when GitHub itself says no. */
const REFUSED = /Permission denied \(publickey\)|Repository not found|HTTP 40[13]/i;

type SocketFetch = (path: string) => Promise<Response>;

/**
 * One fetch, the way the lead fetches. Over the relay it names the commits
 * the clone holds, so an up-to-date clone is answered 204 with no download;
 * a bundle is dropped unread. With the lead's own key it asks GitHub for one
 * ref. Neither changes the clone.
 */
export async function tryFetch(
  ask: FetchAsk,
  board: string,
  socket: SocketFetch,
  git: GitRun = runGit,
): Promise<NonNullable<CloneFacts['fetch']>> {
  if (ask.via === 'key') {
    // By address and outside the clone, so the clone's config is not used.
    const url = git(['config', '--file', join(ask.path, '.git/config'), 'remote.origin.url']).out;
    const from = GITHUB_URL.test(url) ? url : `git@github.com:${ask.repo}.git`;
    const r = git(['-C', '/', 'ls-remote', '--exit-code', '--', from, 'HEAD'], FETCH_MS);
    const code =
      r.status === 0
        ? 'ok'
        : r.status === -1
          ? 'timeout'
          : REFUSED.test(r.err)
            ? 'refused'
            : 'git-failed';
    return { via: 'key', ok: code === 'ok', code };
  }
  const q = new URLSearchParams({ repo: ask.repo, have: ask.have.join(',') });
  try {
    const res = await socket(`/workspaces/${board}/git/fetch?${q}`);
    if (res.status === 204 || res.status === 200) {
      await res.body?.cancel();
      return { via: 'relay', ok: true, code: 'ok' };
    }
    const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
    const code = typeof body?.error === 'string' ? body.error : '';
    return {
      via: 'relay',
      ok: false,
      code: /^[a-z0-9-]{1,40}$/.test(code) ? code : `status-${res.status}`,
    };
  } catch (err) {
    const late = (err as { name?: unknown } | null)?.name === 'TimeoutError';
    return { via: 'relay', ok: false, code: late ? 'timeout' : 'no-answer' };
  }
}

type Get = (path: string, accept: string) => Promise<Response>;

/** The board's page three times, and whether `agentId` leads it and listens. */
export async function boardFacts(
  board: string,
  agentId: string,
  get: Get,
  clock: () => number,
): Promise<Pick<ProbeFacts, 'page' | 'roster'>> {
  const page: Timing[] = [];
  for (let i = 0; i < 3; i++) {
    const from = clock();
    try {
      const res = await get(`/workspaces/${board}`, 'text/html');
      await res.arrayBuffer();
      page.push({ status: res.status, ms: clock() - from });
    } catch {
      page.push({ status: 0, ms: clock() - from });
    }
  }
  return { page, roster: await roster(board, agentId, get) };
}

async function roster(board: string, agentId: string, get: Get): Promise<ProbeFacts['roster']> {
  try {
    const res = await get(`/workspaces/${board}/agents`, 'application/json');
    const o = (await res.json()) as { attachments?: unknown; seat?: unknown };
    if (!Array.isArray(o.attachments) || !isObj(o.seat)) return null;
    const me = o.attachments.find((a) => isObj(a) && a.agentId === agentId);
    return {
      seat: o.seat.leadAgentId === agentId,
      listening: isObj(me) && me.listening === true,
    };
  } catch {
    return null;
  }
}

/** Run one role; its arguments are the root probe's, as JSON. */
export async function runRole(role: string, arg: string): Promise<unknown> {
  const o = JSON.parse(arg) as {
    board?: string;
    agentId?: string;
    socket?: string;
    asks?: FetchAsk[];
  };
  if (role === 'lead-files') return { lead: leadFiles(Date.now()), checkouts: checkouts() };
  if (role === 'lead-fetch') {
    const out: Array<CloneFacts['fetch']> = [];
    for (const ask of o.asks ?? []) {
      out.push(
        await tryFetch(ask, o.board ?? '', (path) =>
          fetch(`http://localhost${path}`, {
            unix: o.socket ?? '',
            signal: AbortSignal.timeout(FETCH_MS),
          } as RequestInit),
        ),
      );
    }
    return out;
  }
  if (role === 'cw-board') {
    return boardFacts(
      o.board ?? '',
      o.agentId ?? '',
      (path, accept) =>
        fetch(`http://127.0.0.1:8787${path}`, {
          headers: { host: 'localhost:8787', accept },
          redirect: 'manual',
          signal: AbortSignal.timeout(REQUEST_MS),
        }),
      () => performance.now(),
    );
  }
  throw new Error(`unknown role ${role}`);
}
