/**
 * What `bun run machine:ready` reads ON the machine
 * (`infra/project-machine/ready-probe.ts`, `ready-roles.ts`), driven over a
 * made-up /proc and stand-in sockets. No secret the machine
 * holds may be in the report.
 */
import { describe, expect, it } from 'bun:test';
import type { Proc } from '../../../infra/project-machine/machine-facts.ts';
import { parseProbe } from '../../../infra/project-machine/ready-facts.ts';
import { type ProbeIo, probe } from '../../../infra/project-machine/ready-probe.ts';
import {
  type FetchAsk,
  type GitRun,
  boardFacts,
  tryFetch,
} from '../../../infra/project-machine/ready-roles.ts';
import { encodePushKeys } from '../src/git-push/credential.ts';
import { report } from './project-machine-ready-fixture.ts';

const SECRET = 'sekrit-value-never-reported';
const BOARD = 'w-harbor';
const COMMIT = 'a'.repeat(40);
/** Shaped like a key, and not one. */
const FAKE_KEY = `-----BEGIN OPENSSH PRIVATE KEY-----\n${'b3BlbnNzaC1rZXktdjEAAAAA'.repeat(3)}\nZmFrZS1rZXktZm9yLXRlc3RzLW9ubHk=\n-----END OPENSSH PRIVATE KEY-----\n`;
const LEAD = 10004;
const CLAUDE = [
  'claude',
  '--plugin-dir',
  '/app/packages/plugin',
  '--dangerously-load-development-channels',
  'plugin:claude-workspaces@inline',
];

const proc = (
  pid: number,
  ppid: number,
  uid: number,
  cmdline: string[],
  env: Record<string, string> = {},
): Proc => ({ pid, ppid, uid, cmdline, environ: () => env });

/** A process's /proc stat line, with `ticks` of user time. */
const stat = (pid: number, ticks: number, start = 100) =>
  `${pid} (a (odd) name) S 1 ${'0 '.repeat(9)}${ticks} 0 0 0 20 0 1 0 ${start} 0`;
const cpuLine = (idle: number, steal: number) =>
  `cpu  100 0 0 ${idle} 0 0 0 ${steal} 0 0\ncpu0 1 1 1 1\nbtime 1700000000\n`;

interface Machine {
  leadEnv?: Record<string, string>;
  claude?: string[];
  policy?: string | null;
  /** The watch's ticks before and after the window; none when absent. */
  watch?: [number, number];
  steal?: [number, number];
  checkouts?: unknown[];
  cgroup?: { max: string; session: string };
  pushKeys?: string;
  /** The lead's environment cannot be read. */
  noLeadEnv?: boolean;
  noServerEnv?: boolean;
}

function machine(m: Machine = {}) {
  let waited = 0;
  const asked: Array<{ user: string; role: string; arg: unknown }> = [];
  const io: ProbeIo = {
    procs: () => [
      proc(1, 0, 0, ['tini', '--', '/app/infra/project-machine/entrypoint.sh']),
      proc(2, 1, 0, ['/bin/bash', '/app/infra/project-machine/entrypoint.sh'], { TOKEN: SECRET }),
      proc(
        3,
        2,
        10001,
        ['bun', 'run', `/data/releases/${COMMIT}/packages/server/src/bin.ts`],
        m.noServerEnv
          ? {}
          : {
              CW_HOME_ANSWER_PUBLIC_KEY: 'public-half',
              CW_PUBLIC_BASE_URL: 'https://harborlight.example/',
              CW_OWNER_EMAIL: 'alice@example.com',
              CW_GITHUB_PUSH_KEYS: m.pushKeys ?? SECRET,
            },
      ),
      proc(
        4,
        1,
        LEAD,
        m.claude ?? CLAUDE,
        m.noLeadEnv ? {} : { CLAUDE_CODE_OAUTH_TOKEN: SECRET, ...m.leadEnv },
      ),
      // A tool the session runs, with a setting of its own that is not the session's.
      proc(5, 4, LEAD, ['claude', '-p', 'x'], { DO_NOT_TRACK: '1' }),
      ...(m.watch
        ? [
            proc(6, 2, 0, [
              'bash',
              '/app/infra/project-machine/lead-memory.sh',
              'watch',
              '1280M',
              '10004',
            ]),
          ]
        : []),
    ],
    read: (path) => {
      if (path === '/etc/passwd') return 'cw:x:10001:1::/:\nlead:x:10004:1::/:\n';
      if (path === '/proc/stat')
        return waited ? cpuLine(6000, m.steal?.[1] ?? 0) : cpuLine(0, m.steal?.[0] ?? 0);
      if (path === '/proc/6/stat') return stat(6, m.watch?.[waited ? 1 : 0] ?? 0);
      if (path === '/proc/4/stat') return stat(4, 0);
      if (path === '/data/cw/git-push.json') return m.policy ?? null;
      if (path === '/sys/fs/cgroup/cw-lead/memory.max') return m.cgroup?.max ?? null;
      if (path === '/proc/4/cgroup') return m.cgroup?.session ?? null;
      return null;
    },
    env: { FLY_APP_NAME: 'cw-harborlight', CW_LEAD_BOARD: BOARD, CLOUDFLARE_TUNNEL_TOKEN: SECRET },
    clock: () => waited,
    wait: async (ms) => {
      waited += ms;
    },
    role: (user, role, arg) => {
      asked.push({ user, role, arg });
      if (role === 'lead-files')
        return {
          lead: {
            settingsEnv: [],
            health: 'running',
            stalled: null,
            inboxMinutes: null,
            channelAt: null,
            wakeAt: null,
            transcript: 'whole',
            sent: { at: null },
          },
          checkouts: m.checkouts ?? [],
        };
      if (role === 'lead-fetch')
        return (arg as { asks: FetchAsk[] }).asks.map((a) => ({
          via: a.via,
          ok: true,
          code: 'ok',
        }));
      return { page: [{ status: 200, ms: 5 }], roster: { seat: true, listening: true } };
    },
    image: () => ({ serial: 7, bun: '1.3.4', lockSha256: 'c'.repeat(64) }),
    releases: () => ({
      current: { commit: COMMIT, serial: 9 },
      previous: null,
      trial: null,
      failed: [],
    }),
  };
  return { io, asked };
}

/** The report, through the parser the Mac uses. */
async function read(m: Machine = {}) {
  const { io, asked } = machine(m);
  const facts = parseProbe(report(await probe(io, 60)));
  if (typeof facts === 'string') throw new Error(facts);
  return { facts, asked };
}

describe('the report a machine gives', () => {
  it('reads a healthy machine, and reports no secret it holds', async () => {
    const { facts } = await read({ watch: [100, 106], steal: [10, 11] });
    expect(facts).toMatchObject({
      board: BOARD,
      agentId: 'agent-harborlight-lead',
      session: { running: true, forbiddenEnv: [], channelFlag: true, startedAt: 1_700_000_001_000 },
      roster: { seat: true, listening: true },
      release: { running: COMMIT, serial: 9 },
      answer: { owner: true },
    });
    const text = JSON.stringify(facts);
    for (const held of [SECRET, 'alice@example.com', 'harborlight.example', 'public-half'])
      expect(text).not.toContain(held);
  });

  it('names each telemetry setting in the session, and not a tool’s', async () => {
    expect((await read()).facts.session?.forbiddenEnv).toEqual([]);
    const { facts } = await read({ leadEnv: { DISABLE_TELEMETRY: '1', DO_NOT_TRACK: '1' } });
    expect(facts.session?.forbiddenEnv).toEqual(['DISABLE_TELEMETRY', 'DO_NOT_TRACK']);
  });

  it('sees a session started without the channel', async () => {
    const { facts } = await read({ claude: ['claude', '--plugin-dir', '/app/packages/plugin'] });
    expect(facts.session).toMatchObject({ running: true, channelFlag: false });
  });

  it('measures the watch and the withheld CPU over the window', async () => {
    const { facts } = await read({ watch: [100, 466], steal: [0, 2000] });
    expect(facts.cpu?.seconds).toBe(60);
    // 366 ticks of 100 a second, over 60 seconds.
    expect(facts.cpu?.watchPercent).toBeCloseTo(6.1);
    expect(facts.cpu?.stealPercent).toBeCloseTo(25);
    const none = await read();
    expect(none.facts.cpu).toMatchObject({
      watchRunning: false,
      watchPercent: null,
      cgroup: false,
    });
  });

  it('counts a cgroup only when it has a limit and the session is in it', async () => {
    const limits = async (max: string, session: string) =>
      (await read({ cgroup: { max, session } })).facts.cpu?.cgroup;
    expect(await limits('1342177280\n', '0::/cw-lead\n')).toBe(true);
    // A folder the boot made and could not set, and a session outside it.
    expect(await limits('max\n', '0::/cw-lead\n')).toBe(false);
    expect(await limits('1342177280\n', '0::/\n')).toBe(false);
  });

  it('fetches each clone by the route its repo has', async () => {
    const clone = (repo: string, empty = false) => ({
      path: `/x/${repo}`,
      repo,
      have: [COMMIT],
      empty,
    });
    const policy = (entry: unknown) => JSON.stringify({ boards: { [BOARD]: entry } });
    const both = await read({
      policy: policy({
        repos: [{ repo: 'Alice/Harborlight' }],
        proxy: { keySha256: 'd'.repeat(64) },
      }),
      checkouts: [clone('alice/harborlight'), clone('alice/empty', true), clone('bob/riverbend')],
    });
    expect(both.facts.git).toEqual({
      policy: 'ok',
      repos: ['Alice/Harborlight'],
      proxy: true,
      keys: false,
    });
    expect(both.facts.clones?.map((c) => [c.repo, c.empty, c.fetch?.via])).toEqual([
      ['alice/harborlight', false, 'key'],
      ['alice/empty', true, undefined],
      ['bob/riverbend', false, 'relay'],
    ]);
    const neither = await read({
      policy: policy({ repos: [] }),
      checkouts: [clone('bob/riverbend')],
    });
    expect(neither.facts.clones).toEqual([{ repo: 'bob/riverbend', empty: false, fetch: null }]);
    expect(neither.asked.some((a) => a.role === 'lead-fetch')).toBe(false);
    expect((await read({ policy: '{' })).facts.git?.policy).toBe('unparseable');
    expect((await read()).facts.git?.policy).toBe('absent');
  });

  it('tries eight fetches, the listed repos first, and says which it did not try', async () => {
    const policy = JSON.stringify({
      boards: {
        [BOARD]: { repos: [{ repo: 'harborlight/r9' }], proxy: { keySha256: 'd'.repeat(64) } },
      },
    });
    const found = Array.from({ length: 10 }, (_, i) => ({
      path: `/x/${i}`,
      repo: `harborlight/r${i}`,
      have: [COMMIT],
      empty: false,
    }));
    const { facts } = await read({ policy, checkouts: found });
    const codes = facts.clones?.map((c) => c.fetch?.code);
    expect(codes?.filter((c) => c === 'ok')).toHaveLength(8);
    expect(codes?.[9]).toBe('ok');
    expect(codes?.[8]).toBe('not-tried');
  });

  it('wants a usable push key for every listed repo', async () => {
    const policy = JSON.stringify({
      boards: { [BOARD]: { repos: [{ repo: 'Alice/Harborlight' }, { repo: 'bob/riverbend' }] } },
    });
    const keys = async (...repos: string[]) => {
      const pushKeys = encodePushKeys(new Map(repos.map((name) => [name, FAKE_KEY])));
      return (await read({ policy, pushKeys })).facts.git?.keys;
    };
    expect(await keys('alice/harborlight', 'bob/riverbend')).toBe(true);
    expect(await keys('alice/harborlight')).toBe(false);
  });

  it('does not call a session clean when its environment was not read', async () => {
    expect((await read({ noLeadEnv: true })).facts.session).toBeNull();
  });

  it('does not call the server’s keys missing when its environment was not read', async () => {
    const policy = JSON.stringify({ boards: { [BOARD]: { repos: [{ repo: 'bob/riverbend' }] } } });
    const { facts } = await read({ noServerEnv: true, policy });
    expect(facts.answer).toBeNull();
    expect(facts.git?.keys).toBeNull();
  });

  it('asks for the lead’s files as lead and the board as cw', async () => {
    const { asked } = await read();
    expect(asked.map((a) => [a.user, a.role])).toEqual([
      ['lead', 'lead-files'],
      ['cw', 'cw-board'],
    ]);
  });
});

describe('the requests on the machine', () => {
  const ask: FetchAsk = { path: '/x', repo: 'alice/harborlight', have: [COMMIT], via: 'relay' };

  it('fetches with the commits the clone holds, and never reads a bundle', async () => {
    const paths: string[] = [];
    let cancelled = false;
    const bundle = new ReadableStream({
      cancel() {
        cancelled = true;
      },
    });
    const upToDate = await tryFetch(ask, BOARD, async (path) => {
      paths.push(path);
      return new Response(null, { status: 204 });
    });
    expect(upToDate).toEqual({ via: 'relay', ok: true, code: 'ok' });
    const q = new URL(paths[0] ?? '', 'http://board').searchParams;
    expect([q.get('repo'), q.get('have')]).toEqual(['alice/harborlight', COMMIT]);
    expect((await tryFetch(ask, BOARD, async () => new Response(bundle))).ok).toBe(true);
    expect(cancelled).toBe(true);
  });

  it('carries back a refusal’s code and none of its words', async () => {
    const answer = (status: number, body: unknown) =>
      tryFetch(ask, BOARD, async () => Response.json(body, { status }));
    expect(await answer(503, { error: 'proxy-offline', message: SECRET })).toEqual({
      via: 'relay',
      ok: false,
      code: 'proxy-offline',
    });
    expect((await answer(500, { error: `Bad ${SECRET}` })).code).toBe('status-500');
    expect(
      (
        await tryFetch(ask, BOARD, async () => {
          throw new Error('refused');
        })
      ).code,
    ).toBe('no-answer');
  });

  it('does not call a fetch that timed out a fault of the board', async () => {
    const late = await tryFetch(ask, BOARD, async () => {
      throw new DOMException('late', 'TimeoutError');
    });
    expect(late.code).toBe('timeout');
  });

  it('asks GitHub by the clone’s address, and says refused only when GitHub did', async () => {
    const ran: string[][] = [];
    const withKey = (origin: string, status: number, err: string) => {
      const git: GitRun = (args) => {
        ran.push(args);
        return args[0] === 'config'
          ? { status: 0, out: origin, err: '' }
          : { status, out: '', err };
      };
      return tryFetch(
        { ...ask, repo: 'harborlight/app', via: 'key' },
        BOARD,
        async () => new Response(),
        git,
      );
    };
    const https = 'https://github.com/harborlight/app.git';
    expect(await withKey(https, 0, '')).toEqual({ via: 'key', ok: true, code: 'ok' });
    expect(ran.at(-1)).toContain(https);
    // An address that could run a command is not used.
    await withKey('ext::sh -c id', 0, '');
    expect(ran.at(-1)).toContain('git@github.com:harborlight/app.git');
    const code = async (status: number, err: string) => (await withKey(https, status, err)).code;
    expect(await code(128, 'git@github.com: Permission denied (publickey).')).toBe('refused');
    expect(await code(128, 'ssh: Could not resolve hostname github.com')).toBe('git-failed');
    expect(await code(-1, '')).toBe('timeout');
  });

  it('asks for the page three times, and reads the seat and the stream', async () => {
    let t = 0;
    const asked: string[] = [];
    const facts = (attachments: unknown[], leadAgentId: string) =>
      boardFacts(
        BOARD,
        'agent-harborlight-lead',
        async (path) => {
          asked.push(path);
          t += 100;
          return path.endsWith('/agents')
            ? Response.json({ attachments, seat: { leadAgentId } })
            : new Response('<html>');
        },
        () => t,
      );
    expect(
      await facts(
        [{ agentId: 'agent-harborlight-lead', listening: true }],
        'agent-harborlight-lead',
      ),
    ).toEqual({
      page: [100, 100, 100].map((ms) => ({ status: 200, ms })),
      roster: { seat: true, listening: true },
    });
    expect(asked).toHaveLength(4);
    expect((await facts([], 'agent-bob')).roster).toEqual({ seat: false, listening: false });
  });
});
