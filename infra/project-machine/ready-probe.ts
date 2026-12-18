#!/usr/bin/env bun
/**
 * Runs ON a project machine, as root over `fly ssh console`, for
 * `bun run machine:ready` (`ready.ts`), which sends it with `probeCommand`.
 *
 *   bun ready-probe.ts probe <seconds>     the report, one line of JSON
 *   bun ready-probe.ts <role> <json>       one part of it, as `lead` or `cw`
 *
 * Read-only. Root reads /proc, the release state and `git-push.json`.
 * Everything in the lead's folders is read as `lead`, and the board's REST as
 * `cw` (`ready-roles.ts`), each child with a clean environment: root's holds
 * the machine's Fly secrets. What may be reported is in `ready-facts.ts`.
 *
 * The CPU window comes first, so this probe's own work is not in it.
 */
import { spawnSync } from 'node:child_process';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentIdForName } from '../../packages/core/src/identity.ts';
import { PUSH_KEYS_ENV, parsePushKeys } from '../../packages/server/src/git-push/credential.ts';
import { parsePolicy, proxyHashes } from '../../packages/server/src/git-push/policy.ts';
import { PATHS, type Proc, findServer, loginUsers } from './machine-facts.ts';
import {
  type CloneFacts,
  FORBIDDEN_ENV,
  NO_PROBE,
  PROBE_START,
  PROBE_VERSION,
  type ProbeFacts,
} from './ready-facts.ts';
import type { Checkout, FetchAsk } from './ready-roles.ts';
import { runRole } from './ready-roles.ts';
import { type ReleaseState, readImage, readState, sha256Hex } from './release-store.ts';
import { realFactsIo } from './wall-probe.ts';

const IMAGE = '/app';
const RELEASES = '/data/releases';
const LEAD_CGROUP = '/sys/fs/cgroup/cw-lead';
const SOCKETS = '/data/boards';
/** Fetches tried in one run; each is a request to GitHub. */
const MAX_FETCHES = 8;
const TICKS_PER_SECOND = 100;
/** Passed from the lead's session to its fetch check: addresses of the machine's own proxy. */
const PROXY_VARS = [
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'https_proxy',
  'http_proxy',
  'NO_PROXY',
  'no_proxy',
];

/**
 * What the Mac runs on the machine. Only the image's probe runs: root owns
 * the image, and this runs as root with the machine's secrets. A release
 * belongs to `cwrelease`, which talks to the network.
 */
export function probeCommand(seconds: number, image = IMAGE): string {
  const probe = `${image}/infra/project-machine/ready-probe.ts`;
  return [
    `echo ${PROBE_START}`,
    `if [ -f ${probe} ]; then cd ${image} && exec bun ${probe} probe ${seconds}; fi`,
    `echo ${NO_PROBE}`,
  ].join('; ');
}

export interface ProbeIo {
  procs: () => Proc[];
  read: (path: string) => string | null;
  env: Record<string, string | undefined>;
  clock: () => number;
  wait: (ms: number) => Promise<void>;
  /** Run a role as a user; null when it failed. */
  role: (user: 'lead' | 'cw', role: string, arg: unknown, env?: Record<string, string>) => unknown;
  image: () => { serial: number; bun: string; lockSha256: string } | null;
  releases: () => ReleaseState;
}

/** The lead's Claude Code: its oldest `claude` process no other one started. */
export function leadSession(procs: readonly Proc[], uid: number | undefined): Proc | undefined {
  const isClaude = (p: Proc) =>
    uid !== undefined &&
    p.uid === uid &&
    p.cmdline.slice(0, 2).some((a) => basename(a) === 'claude');
  const claudes = procs.filter(isClaude);
  const pids = new Set(claudes.map((p) => p.pid));
  return claudes.filter((p) => !pids.has(p.ppid)).sort((a, b) => a.pid - b.pid)[0];
}

/** Whether the session was started to listen on the plugin's channel. */
export function listensOnChannel(cmdline: readonly string[]): boolean {
  const at = cmdline.indexOf('--dangerously-load-development-channels');
  return at >= 0 && cmdline.slice(at + 1).includes('plugin:claude-workspaces@inline');
}

/** A process's fields after its name, which may itself hold spaces. */
const statFields = (stat: string): string[] => stat.slice(stat.lastIndexOf(')') + 2).split(' ');

/** When a process started, in epoch ms, or null. */
export function startedAt(pidStat: string | null, procStat: string | null): number | null {
  const boot = Number(/^btime (\d+)/m.exec(procStat ?? '')?.[1]);
  const ticks = pidStat === null ? Number.NaN : Number(statFields(pidStat)[19]);
  const at = (boot + ticks / TICKS_PER_SECOND) * 1000;
  return Number.isFinite(at) ? at : null;
}

/** CPU ticks a process and its finished children used, or null. */
export function ticksOf(pidStat: string | null): number | null {
  if (pidStat === null) return null;
  const sum = statFields(pidStat)
    .slice(11, 15)
    .reduce((n, f) => n + Number(f), 0);
  return Number.isFinite(sum) ? sum : null;
}

/** All ticks and the stolen ones on /proc/stat's first line, or null. */
export function cpuTicks(stat: string | null): { total: number; steal: number } | null {
  const line = /^cpu +([\d ]+)$/m.exec(stat ?? '')?.[1];
  // user nice system idle iowait irq softirq steal; guest time is inside user.
  const f = (line ?? '').trim().split(/ +/).map(Number).slice(0, 8);
  if (f.length < 8) return null;
  return { total: f.reduce((a, b) => a + b, 0), steal: f[7] ?? 0 };
}

/** root's memory watch (`lead-memory.sh watch`), not a subshell of it. */
export function memoryWatch(procs: readonly Proc[]): Proc | undefined {
  const isWatch = (p: Proc) =>
    p.uid === 0 && (p.cmdline[1] ?? '').endsWith('/lead-memory.sh') && p.cmdline[2] === 'watch';
  const found = procs.filter(isWatch);
  return found.find((p) => !found.some((o) => o.pid === p.ppid));
}

/** Whether the kernel limits the lead: its group has a limit, and the session is in it. */
function cgroupLimits(io: ProbeIo, session: Proc | undefined): boolean {
  if (!/^\d+$/.test((io.read(`${LEAD_CGROUP}/memory.max`) ?? '').trim())) return false;
  const inside = session ? io.read(`/proc/${session.pid}/cgroup`) : null;
  return session === undefined || /^0::\/cw-lead$/m.test(inside ?? '');
}

async function cpu(
  io: ProbeIo,
  seconds: number,
): Promise<Omit<NonNullable<ProbeFacts['cpu']>, 'cgroup'> | null> {
  const sample = () => {
    const watch = memoryWatch(io.procs());
    return {
      at: io.clock(),
      cpu: cpuTicks(io.read('/proc/stat')),
      pid: watch?.pid ?? null,
      ticks: watch ? ticksOf(io.read(`/proc/${watch.pid}/stat`)) : null,
    };
  };
  const a = sample();
  await io.wait(seconds * 1000);
  const b = sample();
  const took = (b.at - a.at) / 1000;
  if (!a.cpu || !b.cpu || b.cpu.total <= a.cpu.total || took <= 0) return null;
  const steady = a.pid === b.pid && a.ticks !== null && b.ticks !== null && b.ticks >= a.ticks;
  return {
    seconds: took,
    stealPercent: (Math.max(0, b.cpu.steal - a.cpu.steal) / (b.cpu.total - a.cpu.total)) * 100,
    watchPercent: steady
      ? (((b.ticks ?? 0) - (a.ticks ?? 0)) / TICKS_PER_SECOND / took) * 100
      : null,
    watchRunning: b.pid !== null,
  };
}

/** A process's environment, or null when it has none to read. */
function envOf(p: Proc | undefined): Record<string, string> | null {
  const env = p?.environ() ?? {};
  return Object.keys(env).length > 0 ? env : null;
}

function gitFacts(
  io: ProbeIo,
  board: string,
  server: Proc | undefined,
): NonNullable<ProbeFacts['git']> {
  const env = envOf(server);
  const text = io.read(join(PATHS.data, 'git-push.json'));
  if (text === null) return { policy: 'absent', repos: [], proxy: false, keys: null };
  const rules = parsePolicy(text);
  if (rules === null) return { policy: 'unparseable', repos: [], proxy: false, keys: null };
  const repos = (rules.get(board) ?? []).map((r) => r.repo);
  const held = env && parsePushKeys(env[PUSH_KEYS_ENV] ?? '');
  return {
    policy: 'ok',
    repos,
    proxy: proxyHashes(text).has(board),
    keys: env && repos.every((r) => held?.has(r.toLowerCase())),
  };
}

const sameRepo = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Each checkout, and the result of one fetch by the route its repo has. */
function cloneFacts(
  io: ProbeIo,
  board: string,
  found: readonly Checkout[],
  git: NonNullable<ProbeFacts['git']>,
  env: Record<string, string>,
): CloneFacts[] {
  const listed = (repo: string) => git.repos.some((r) => sameRepo(r, repo));
  const asks = found.map((c): FetchAsk | null => {
    if (c.repo === null || c.empty !== false) return null;
    const { repo } = c;
    const via = listed(repo) ? 'key' : git.proxy ? 'relay' : null;
    return via && { path: c.path, repo, have: c.have, via };
  });
  // The board's listed repos first, so the limit leaves out the others.
  const sent = asks
    .filter((a): a is FetchAsk => a !== null)
    .sort((a, b) => Number(listed(b.repo)) - Number(listed(a.repo)))
    .slice(0, MAX_FETCHES);
  const got =
    sent.length === 0
      ? []
      : io.role(
          'lead',
          'lead-fetch',
          { board, socket: `${SOCKETS}/${board}.sock`, asks: sent },
          env,
        );
  const answers = Array.isArray(got) ? (got as Array<CloneFacts['fetch']>) : [];
  return found.map((c, i) => {
    const ask = asks[i];
    const fetch = ask
      ? sent.includes(ask)
        ? (answers[sent.indexOf(ask)] ?? { via: ask.via, ok: false, code: 'not-read' })
        : { via: ask.via, ok: false, code: 'not-tried' }
      : null;
    return { repo: c.repo, empty: c.empty, fetch };
  });
}

/** A public value's digest, for the Mac to compare; null when it is not set. */
const digest = (v: string | undefined): string | null => (v?.trim() ? sha256Hex(v.trim()) : null);

function originOf(v: string | undefined): string | undefined {
  try {
    return v ? new URL(v).origin : undefined;
  } catch {
    return undefined;
  }
}

function releaseFacts(io: ProbeIo, server: Proc | undefined): ProbeFacts['release'] {
  const bin = server?.cmdline.find((a) => a.endsWith('/packages/server/src/bin.ts'));
  const image = io.image();
  if (!bin || !image) return null;
  const state = io.releases();
  const commit = /\/([0-9a-f]{40})\/packages\//.exec(bin)?.[1];
  const ref = [state.current, state.trial, state.previous].find((r) => r?.commit === commit);
  if (commit && !ref) return null;
  return {
    running: commit ?? 'image',
    serial: ref?.serial ?? image.serial,
    failed: state.failed.map((f) => f.commit),
    bun: image.bun,
    lock: image.lockSha256,
  };
}

export async function probe(io: ProbeIo, seconds: number): Promise<ProbeFacts & { v: number }> {
  const cpuFacts = await cpu(io, seconds);
  const procs = io.procs();
  const uids = new Map(loginUsers(io.read('/etc/passwd') ?? '').map((u) => [u.name, u.uid]));
  const server = findServer(procs, uids.get('cw'));
  const session = leadSession(procs, uids.get('lead'));
  const leadEnv = envOf(session);
  const sessionEnv = leadEnv ?? {};
  const project = (io.env.FLY_APP_NAME ?? '').replace(/^cw-/, '');
  const board = io.env.CW_LEAD_BOARD?.trim() || null;
  const agentId = agentIdForName(io.env.CW_LEAD_AGENT_NAME?.trim() || `${project}-lead`);
  const proxy = Object.fromEntries(
    PROXY_VARS.flatMap((k) => (sessionEnv[k] ? [[k, sessionEnv[k] as string]] : [])),
  );
  const files = io.role('lead', 'lead-files', {}) as {
    lead?: ProbeFacts['lead'];
    checkouts?: Checkout[];
  } | null;
  const git = board ? gitFacts(io, board, server) : null;
  const onBoard = board
    ? (io.role('cw', 'cw-board', { board, agentId }) as Pick<ProbeFacts, 'page' | 'roster'> | null)
    : null;
  const env = envOf(server);
  return {
    v: PROBE_VERSION,
    board,
    agentId,
    session:
      session && !leadEnv
        ? null
        : {
            running: session !== undefined,
            forbiddenEnv: FORBIDDEN_ENV.filter((n) => (sessionEnv[n] ?? '') !== ''),
            channelFlag: session !== undefined && listensOnChannel(session.cmdline),
            startedAt: session
              ? startedAt(io.read(`/proc/${session.pid}/stat`), io.read('/proc/stat'))
              : null,
          },
    lead: files?.lead ?? null,
    roster: onBoard?.roster ?? null,
    cpu: cpuFacts && { ...cpuFacts, cgroup: cgroupLimits(io, session) },
    page: onBoard?.page ?? null,
    git,
    clones:
      board && git && Array.isArray(files?.checkouts)
        ? cloneFacts(io, board, files.checkouts, git, proxy)
        : null,
    answer: env
      ? {
          keySha: digest(env.CW_HOME_ANSWER_PUBLIC_KEY),
          addressSha: digest(originOf(env.CW_PUBLIC_BASE_URL)),
          owner: (env.CW_OWNER_EMAIL ?? '').trim() !== '',
        }
      : null,
    release: releaseFacts(io, server),
  };
}

/** This file again, as another user, with nothing of root's environment. */
function runAs(user: 'lead' | 'cw', role: string, arg: unknown, env: Record<string, string> = {}) {
  const self = fileURLToPath(import.meta.url);
  const r = spawnSync(
    'setpriv',
    [
      `--reuid=${user}`,
      `--regid=${user}`,
      '--init-groups',
      '--',
      'bun',
      self,
      role,
      JSON.stringify(arg),
    ],
    {
      encoding: 'utf8',
      timeout: 280_000,
      maxBuffer: 1024 * 1024,
      cwd: '/',
      env: {
        ...env,
        PATH: process.env.PATH ?? '',
        HOME: `/home/${user}`,
        USER: user,
        LOGNAME: user,
      },
    },
  );
  try {
    return r.status === 0 ? (JSON.parse(r.stdout) as unknown) : null;
  } catch {
    return null;
  }
}

const realIo: ProbeIo = {
  procs: realFactsIo.procs,
  read: realFactsIo.read,
  env: process.env,
  clock: () => performance.now(),
  wait: (ms) => Bun.sleep(ms),
  role: runAs,
  image: () => {
    try {
      return readImage(IMAGE);
    } catch {
      return null;
    }
  },
  releases: () => readState(RELEASES),
};

if (import.meta.main) {
  const [command, arg] = process.argv.slice(2);
  try {
    const seconds = Number(arg);
    if (command === 'probe' && seconds > 0) {
      console.log(JSON.stringify(await probe(realIo, seconds)));
    } else if (command && arg) {
      console.log(JSON.stringify(await runRole(command, arg)));
    } else {
      throw new Error('usage');
    }
  } catch {
    // No detail: an error's text could hold a path or a value.
    console.error('[ready-probe] failed');
    process.exit(1);
  }
  process.exit(0);
}
