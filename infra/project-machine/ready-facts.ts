/**
 * What `ready-probe.ts` reports about a project machine, and the parser the
 * Mac reads it with.
 *
 * The report holds ids, numbers, commits, repo names and yes/no. It never
 * holds an environment value, a token, or any text of a message. Two public
 * values, the machine's address and its answer key, come back as a SHA-256
 * only, so the Mac can compare them with its own.
 *
 * Some of it is read from files the lead can write, so nothing is trusted:
 * every field is checked here, and a part that is missing or malformed
 * becomes null, which the judge (`ready-judge.ts`) reports as UNKNOWN.
 */
import { isRepoName } from '../../packages/server/src/git-push/policy.ts';

export const PROBE_VERSION = 1;
/** Printed before the JSON, because `fly ssh console` writes lines of its own. */
export const PROBE_START = 'cw-ready-start';
export const NO_PROBE = 'no-probe';

/** Each one set makes Claude Code drop channel messages (entrypoint.sh says why). */
export const FORBIDDEN_ENV = [
  'DISABLE_TELEMETRY',
  'DO_NOT_TRACK',
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
] as const;

/** More checkouts than this are not reported, so the check is UNKNOWN. */
export const MAX_CLONES = 50;

export interface Timing {
  status: number;
  ms: number;
}

export interface CloneFacts {
  repo: string | null;
  /** The clone holds no commit; null when git would not read it. */
  empty: boolean | null;
  /** How the lead's fetch went; null when no route is set up for the repo. */
  fetch: { via: 'relay' | 'key'; ok: boolean; code: string } | null;
}

export interface ProbeFacts {
  board: string | null;
  agentId: string | null;
  /** The lead's Claude Code process; `startedAt` is epoch ms. */
  session: {
    running: boolean;
    forbiddenEnv: string[];
    channelFlag: boolean;
    startedAt: number | null;
  } | null;
  /** What the lead's own files say. */
  lead: {
    /** Forbidden names set in a Claude Code settings file; null when one does not parse. */
    settingsEnv: string[] | null;
    health: 'running' | 'down' | null;
    /** What the supervisor says holds events back, and since when (epoch ms); `unknown` for words this does not know. */
    stalled: { on: 'prompt' | 'wake' | 'unknown'; at: number } | null;
    /** Minutes the oldest event in the board inbox has waited; null when empty. */
    inboxMinutes: number | null;
    /** Epoch ms of the newest board event, by channel and by typed line. */
    channelAt: number | null;
    wakeAt: number | null;
    /** How much of the transcript was searched for them; null when none was read. */
    transcript: 'whole' | 'cut' | null;
    /** Epoch ms of the newest event the supervisor filed; null when not read. */
    sent: { at: number | null } | null;
  } | null;
  /** From the board's own roster. */
  roster: { seat: boolean; listening: boolean } | null;
  cpu: {
    seconds: number;
    stealPercent: number;
    /** The memory watch's share of one CPU; null when it changed mid-window. */
    watchPercent: number | null;
    watchRunning: boolean;
    cgroup: boolean;
  } | null;
  page: Timing[] | null;
  git: {
    policy: 'ok' | 'absent' | 'unparseable';
    repos: string[];
    proxy: boolean;
    /** The server holds a usable push key for every listed repo; null when not read. */
    keys: boolean | null;
  } | null;
  clones: CloneFacts[] | null;
  answer: { keySha: string | null; addressSha: string | null; owner: boolean } | null;
  release: {
    /** The commit the server runs, or `image`. */
    running: string;
    serial: number;
    failed: string[];
    bun: string;
    lock: string;
  } | null;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Thrown inside one part, so that part alone becomes null. */
class Malformed extends Error {}

function need<T>(v: unknown, ok: (v: unknown) => v is T): T {
  if (!ok(v)) throw new Malformed();
  return v;
}
const isBool = (v: unknown): v is boolean => typeof v === 'boolean';
const isNum = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 && v < 1e15;
const matches =
  (re: RegExp) =>
  (v: unknown): v is string =>
    typeof v === 'string' && re.test(v);
const isId = matches(/^[A-Za-z0-9_-]{1,64}$/);
const isAgent = matches(/^[A-Za-z0-9._-]{1,128}$/);
const isSha256 = matches(/^[0-9a-f]{64}$/);
const isCommit = matches(/^[0-9a-f]{40}$/);
const isCode = matches(/^[a-z0-9-]{1,40}$/);
const isRepo = (v: unknown): v is string => typeof v === 'string' && isRepoName(v);

const orNull = <T>(v: unknown, ok: (v: unknown) => v is T): T | null =>
  v === null ? null : need(v, ok);

function list<T>(v: unknown, max: number, each: (v: unknown) => T): T[] {
  if (!Array.isArray(v) || v.length > max) throw new Malformed();
  return v.map(each);
}

function part<T>(v: unknown, read: (o: Obj) => T): T | null {
  if (!isObj(v)) return null;
  try {
    return read(v);
  } catch (err) {
    if (err instanceof Malformed) return null;
    throw err;
  }
}

const forbidden = (v: unknown): string[] => {
  const names = list(v, 20, (n) => n);
  return FORBIDDEN_ENV.filter((n) => names.includes(n));
};

function oneOf<T extends string>(v: unknown, allowed: readonly T[]): T {
  const found = allowed.find((a) => a === v);
  if (found === undefined) throw new Malformed();
  return found;
}

const stalled = (v: unknown): NonNullable<ProbeFacts['lead']>['stalled'] => {
  if (v === null) return null;
  if (!isObj(v)) throw new Malformed();
  return { on: oneOf(v.on, ['prompt', 'wake', 'unknown'] as const), at: need(v.at, isNum) };
};

const timing = (v: unknown): Timing => {
  if (!isObj(v)) throw new Malformed();
  return { status: need(v.status, isNum), ms: need(v.ms, isNum) };
};

const clone = (v: unknown): CloneFacts => {
  if (!isObj(v)) throw new Malformed();
  const f = v.fetch;
  if (f !== null && !isObj(f)) throw new Malformed();
  return {
    repo: orNull(v.repo, isRepo),
    empty: orNull(v.empty, isBool),
    fetch:
      f === null
        ? null
        : {
            via: oneOf(f.via, ['relay', 'key'] as const),
            ok: need(f.ok, isBool),
            code: need(f.code, isCode),
          },
  };
};

const listOf = <T>(v: unknown, each: (v: unknown) => T): T[] | null =>
  part({ v }, (o) => list(o.v, MAX_CLONES, each));

/** Why there is no report: the machine's code has no probe, or the answer was not one. */
export type ProbeMiss = 'no-probe' | 'unreadable';

export function parseProbe(stdout: string): ProbeFacts | ProbeMiss {
  const lines = stdout.split(/\r?\n/);
  const at = lines.indexOf(PROBE_START);
  if (at < 0) return 'unreadable';
  const text = (lines[at + 1] ?? '').trim();
  if (text === NO_PROBE) return 'no-probe';
  let o: unknown;
  try {
    o = JSON.parse(text);
  } catch {
    return 'unreadable';
  }
  if (!isObj(o)) return 'unreadable';
  if (o.v !== PROBE_VERSION) return 'no-probe';
  return {
    board: isId(o.board) ? o.board : null,
    agentId: isAgent(o.agentId) ? o.agentId : null,
    session: part(o.session, (s) => ({
      running: need(s.running, isBool),
      forbiddenEnv: forbidden(s.forbiddenEnv),
      channelFlag: need(s.channelFlag, isBool),
      startedAt: orNull(s.startedAt, isNum),
    })),
    lead: part(o.lead, (l) => ({
      settingsEnv: l.settingsEnv === null ? null : forbidden(l.settingsEnv),
      health: l.health === null ? null : oneOf(l.health, ['running', 'down'] as const),
      stalled: stalled(l.stalled),
      inboxMinutes: orNull(l.inboxMinutes, isNum),
      channelAt: orNull(l.channelAt, isNum),
      wakeAt: orNull(l.wakeAt, isNum),
      transcript: l.transcript === null ? null : oneOf(l.transcript, ['whole', 'cut'] as const),
      sent: part(l.sent, (s) => ({ at: orNull(s.at, isNum) })),
    })),
    roster: part(o.roster, (r) => ({
      seat: need(r.seat, isBool),
      listening: need(r.listening, isBool),
    })),
    cpu: part(o.cpu, (c) => ({
      seconds: need(c.seconds, isNum),
      stealPercent: need(c.stealPercent, isNum),
      watchPercent: orNull(c.watchPercent, isNum),
      watchRunning: need(c.watchRunning, isBool),
      cgroup: need(c.cgroup, isBool),
    })),
    page: listOf(o.page, timing),
    git: part(o.git, (g) => ({
      policy: oneOf(g.policy, ['ok', 'absent', 'unparseable'] as const),
      repos: list(g.repos, 50, (r) => need(r, isRepo)),
      proxy: need(g.proxy, isBool),
      keys: orNull(g.keys, isBool),
    })),
    clones: listOf(o.clones, clone),
    answer: part(o.answer, (a) => ({
      keySha: orNull(a.keySha, isSha256),
      addressSha: orNull(a.addressSha, isSha256),
      owner: need(a.owner, isBool),
    })),
    release: part(o.release, (r) => ({
      running: r.running === 'image' ? 'image' : need(r.running, isCommit),
      serial: need(r.serial, isNum),
      failed: list(r.failed, 50, (c) => need(c, isCommit)),
      bun: need(r.bun, matches(/^\d+\.\d+\.\d+$/)),
      lock: need(r.lock, isSha256),
    })),
  };
}
