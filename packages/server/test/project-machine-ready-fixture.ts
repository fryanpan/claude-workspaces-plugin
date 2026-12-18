/**
 * One healthy machine and one healthy Mac for the `machine:ready` tests. A
 * test changes the one thing it is about.
 */
import {
  PROBE_START,
  PROBE_VERSION,
  type ProbeFacts,
} from '../../../infra/project-machine/ready-facts.ts';
import type { MacFacts } from '../../../infra/project-machine/ready-mac.ts';
import { runReady } from '../../../infra/project-machine/ready.ts';

export const NOW = Date.UTC(2026, 11, 18, 12, 0, 0);
export const BOARD = 'w-harbor';
const OLD = 'a'.repeat(40);
export const NEWEST = 'b'.repeat(40);
const LOCK = 'c'.repeat(64);
const KEY = 'd'.repeat(64);
const ADDRESS = 'e'.repeat(64);

export const healthyProbe = () => ({
  board: BOARD,
  agentId: 'agent-harborlight-lead',
  session: {
    running: true,
    forbiddenEnv: [] as string[],
    channelFlag: true,
    startedAt: NOW - 3_600_000,
  },
  lead: {
    settingsEnv: [] as string[] | null,
    health: 'running' as const,
    stalled: null as { on: 'prompt' | 'wake'; at: number } | null,
    inboxMinutes: null as number | null,
    channelAt: (NOW - 120_000) as number | null,
    wakeAt: null as number | null,
    transcript: 'whole' as const,
    sent: { at: (NOW - 121_000) as number | null },
  },
  roster: { seat: true, listening: true },
  cpu: {
    seconds: 60,
    stealPercent: 0.4,
    watchPercent: 0.12 as number | null,
    watchRunning: true,
    cgroup: false,
  },
  page: [
    { status: 200, ms: 180 },
    { status: 200, ms: 90 },
    { status: 200, ms: 95 },
  ],
  git: { policy: 'ok' as const, repos: [] as string[], proxy: true, keys: true },
  clones: [
    {
      repo: 'alice/harborlight',
      empty: false,
      fetch: { via: 'relay' as const, ok: true, code: 'ok' },
    },
  ],
  answer: { keySha: KEY as string | null, addressSha: ADDRESS as string | null, owner: true },
  release: { running: NEWEST, serial: 1994, failed: [] as string[], bun: '1.3.4', lock: LOCK },
});

export const healthyMac = () => ({
  boards: [{ boardId: BOARD, reached: true as boolean | null }],
  homeConfig: {
    state: 'ok' as const,
    listed: true,
    key: 'ok' as 'ok' | 'none' | 'refused',
    keySha: KEY as string | null,
    addressSha: ADDRESS as string | null,
  },
  publicPage: [
    { status: 200, ms: 640 },
    { status: 200, ms: 310 },
    { status: 200, ms: 305 },
  ],
  relay: {
    state: 'ok' as const,
    running: true as boolean | null,
    project: {
      id: 'harborlight-lead',
      board: BOARD,
      agentId: 'agent-harborlight-lead',
      answered: true,
    },
    workspaces: {
      id: 'workspaces',
      board: 'w-river',
      agentId: 'agent-workspaces',
      answered: true,
    },
    toProject: { id: 'workspaces:t-1', verdict: 'delivered' as 'delivered' | 'refused' | 'held' },
    toWorkspaces: {
      id: 'harborlight-lead:t-2',
      verdict: 'delivered' as 'delivered' | 'refused' | 'held',
    },
    held: [] as string[],
    failing: [] as string[],
  },
  gitRepos: ['alice/harborlight'] as string[] | null,
  release: { commit: NEWEST, serial: 1994, bun: '1.3.4', lock: LOCK },
});

// The fixtures keep the real shapes.
healthyProbe satisfies () => ProbeFacts;
healthyMac satisfies () => MacFacts;

/** The report as `fly ssh console` returns it. */
export const report = (probe: unknown): string =>
  `Connecting to fdaa::3...\n${PROBE_START}\n${JSON.stringify({ v: PROBE_VERSION, ...(probe as object) })}\n`;

export const OLDER = { running: OLD, serial: 1990 };

export type Probe = ReturnType<typeof healthyProbe>;
export type Mac = ReturnType<typeof healthyMac>;

export async function ready(stdout: string | (() => string), mac: unknown) {
  const lines: string[] = [];
  const apps: string[] = [];
  const code = await runReady(['harborlight'], {
    onMachine: (app) => {
      apps.push(app);
      return typeof stdout === 'string' ? stdout : stdout();
    },
    readMac: async () => mac as MacFacts,
    now: () => NOW,
    log: (l) => lines.push(l),
  });
  const rows = lines.flatMap((l) => {
    const m = /^(PASS|FAIL|UNKNOWN) +(\S+(?: \S+)*) {2,}(.+)$/.exec(l);
    return m ? [{ verdict: m[1], name: m[2], line: m[3] ?? '' }] : [];
  });
  return { code, apps, rows, last: lines.at(-1) };
}

/** The healthy pair with one change, and the checks that then do not pass. */
export async function withChange(change: (p: Probe, m: Mac) => void) {
  const p = healthyProbe();
  const m = healthyMac();
  change(p, m);
  const r = await ready(report(p), m);
  return { ...r, off: r.rows.filter((c) => c.verdict !== 'PASS') };
}

// biome-ignore lint/suspicious/noExplicitAny: a fault is often a shape the healthy type does not allow
export const set = (o: any, values: Record<string, unknown>) => Object.assign(o, values);
