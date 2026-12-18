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
  existsSync,
  fstatSync,
  openSync,
  readSync,
  readdirSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import { newestTranscript, tailLines } from './lead-stuck.ts';
import { githubRepos } from './machine-facts.ts';
import { type CloneFacts, FORBIDDEN_ENV, type ProbeFacts, type Timing } from './ready-facts.ts';

const LEAD_ROOT = '/data/lead';
const WORK = join(LEAD_ROOT, 'work');
/** Where the lead's checkouts live: its work folder, and the dev server's. */
const CLONE_ROOTS = [WORK, '/data/dev/work'];
const MAX_CLONES = 8;
const REQUEST_MS = 30_000;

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
  if (text === null) return [];
  try {
    const env = (JSON.parse(text) as { env?: unknown } | null)?.env;
    return isObj(env) ? FORBIDDEN_ENV.filter((n) => env[n] !== undefined && env[n] !== '') : [];
  } catch {
    return null;
  }
}

/** A regular file's first `max` bytes, or null. Never waits on a pipe. */
function readSmall(path: string, max = 256 * 1024): string | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    if (!fstatSync(fd).isFile()) return null;
    const buf = Buffer.alloc(max);
    return buf.toString('utf8', 0, readSync(fd, buf, 0, max, 0));
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** lead.sh's own words for a running session that is not taking its events. */
const STALLS: Record<string, 'prompt' | 'wake'> = {
  'the development channel prompt was not answered': 'prompt',
  'a board wake is owed and the session is not idle': 'wake',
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
  const on = typeof h.why === 'string' ? STALLS[h.why] : undefined;
  const at = typeof h.at === 'number' ? h.at * 1000 : 0;
  return { health: h.state, stalled: on ? { on, at } : null };
}

/** The lead's own files: settings, health, inbox and transcript. */
export function leadFiles(
  now: number,
  home = '/home/lead',
  root = LEAD_ROOT,
): NonNullable<ProbeFacts['lead']> {
  const work = join(root, 'work');
  const settings = [join(home, '.claude'), join(work, '.claude')].flatMap((d) =>
    ['settings.json', 'settings.local.json'].map((f) => join(d, f)),
  );
  const inbox = statSync(join(root, 'board-inbox.md'), { throwIfNoEntry: false });
  const folder = join(home, '.claude/projects', work.replace(/[^a-zA-Z0-9]/g, '-'));
  const transcript = newestTranscript(folder);
  const set = settings.map((p) => settingsEnv(readSmall(p)));
  return {
    settingsEnv: set.includes(null) ? null : [...new Set(set.flatMap((names) => names ?? []))],
    ...healthOf(readSmall(join(root, 'lead-health.json'), 1024)),
    inboxMinutes: inbox && inbox.size > 0 ? Math.max(0, (now - inbox.mtimeMs) / 60_000) : null,
    ...lastHeard(transcript === null ? [] : tailLines(transcript)),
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

function git(path: string, args: string[]): { status: number; out: string } {
  const r = spawnSync('git', ['-C', path, ...args], {
    encoding: 'utf8',
    timeout: REQUEST_MS,
    maxBuffer: 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  return { status: r.status ?? -1, out: (r.stdout ?? '').trim() };
}

export function checkouts(roots: readonly string[] = CLONE_ROOTS): Checkout[] {
  const inside = roots.flatMap((root) => {
    try {
      const dirs = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory());
      return [root, ...dirs.map((d) => join(root, d.name))];
    } catch {
      return [];
    }
  });
  return inside
    .filter((p) => existsSync(join(p, '.git', 'config')))
    .slice(0, MAX_CLONES)
    .map((path) => {
      const refs = ['refs/remotes/origin/HEAD', 'refs/remotes/origin/main', 'HEAD'].map((ref) =>
        git(path, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]),
      );
      const shas = refs.map((r) => r.out).filter((s) => SHA.test(s));
      // 1 says the ref is not there. Anything else is git failing.
      const failed = refs.some((r) => r.status !== 0 && r.status !== 1);
      return {
        path,
        repo: githubRepos(readSmall(join(path, '.git', 'config')) ?? '')[0] ?? null,
        have: [...new Set(shas)],
        empty: shas.length > 0 ? false : failed ? null : true,
      };
    });
}

export interface FetchAsk {
  path: string;
  repo: string;
  have: string[];
  via: 'relay' | 'key';
}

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
): Promise<NonNullable<CloneFacts['fetch']>> {
  if (ask.via === 'key') {
    const ok = git(ask.path, ['ls-remote', '--exit-code', 'origin', 'HEAD']).status === 0;
    return { via: 'key', ok, code: ok ? 'ok' : 'refused' };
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
  } catch {
    return { via: 'relay', ok: false, code: 'no-answer' };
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
  const signal = () => AbortSignal.timeout(REQUEST_MS);
  if (role === 'lead-files') return { lead: leadFiles(Date.now()), checkouts: checkouts() };
  if (role === 'lead-fetch') {
    const out: Array<CloneFacts['fetch']> = [];
    for (const ask of o.asks ?? []) {
      out.push(
        await tryFetch(ask, o.board ?? '', (path) =>
          fetch(`http://localhost${path}`, {
            unix: o.socket ?? '',
            signal: signal(),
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
          signal: signal(),
        }),
      () => performance.now(),
    );
  }
  throw new Error(`unknown role ${role}`);
}
