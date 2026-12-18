/**
 * What `bun run machine:ready` reads ON the machine
 * (`infra/project-machine/ready-probe.ts`, `ready-roles.ts`), driven over a
 * made-up /proc, temp folders and stand-in sockets. No secret the machine
 * holds may be in the report.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Proc } from '../../../infra/project-machine/machine-facts.ts';
import { parseProbe } from '../../../infra/project-machine/ready-facts.ts';
import { type ProbeIo, probe, probeCommand } from '../../../infra/project-machine/ready-probe.ts';
import {
  type FetchAsk,
  boardFacts,
  checkouts,
  lastHeard,
  leadFiles,
  tryFetch,
} from '../../../infra/project-machine/ready-roles.ts';
import { report } from './project-machine-ready-fixture.ts';

const tmp = mkdtempSync(join(tmpdir(), 'machine-ready-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const dir = (name: string) => mkdtempSync(join(tmp, `${name}-`));

const SECRET = 'sekrit-value-never-reported';
const BOARD = 'w-harbor';
const COMMIT = 'a'.repeat(40);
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
}

function machine(m: Machine = {}) {
  let waited = 0;
  const asked: Array<{ user: string; role: string; arg: unknown }> = [];
  const io: ProbeIo = {
    procs: () => [
      proc(1, 0, 0, ['tini', '--', '/app/infra/project-machine/entrypoint.sh']),
      proc(2, 1, 0, ['/bin/bash', '/app/infra/project-machine/entrypoint.sh'], { TOKEN: SECRET }),
      proc(3, 2, 10001, ['bun', 'run', `/data/releases/${COMMIT}/packages/server/src/bin.ts`], {
        CW_HOME_ANSWER_PUBLIC_KEY: 'public-half',
        CW_PUBLIC_BASE_URL: 'https://harborlight.example/',
        CW_OWNER_EMAIL: 'alice@example.com',
        CW_GITHUB_PUSH_KEYS: SECRET,
      }),
      proc(4, 1, LEAD, m.claude ?? CLAUDE, { CLAUDE_CODE_OAUTH_TOKEN: SECRET, ...m.leadEnv }),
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
            inboxMinutes: null,
            channelAt: null,
            wakeAt: null,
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
      keys: true,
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

  it('asks for the lead’s files as lead and the board as cw', async () => {
    const { asked } = await read();
    expect(asked.map((a) => [a.user, a.role])).toEqual([
      ['lead', 'lead-files'],
      ['cw', 'cw-board'],
    ]);
  });
});

describe('the lead’s own files', () => {
  const at = (minute: number) => `2026-12-18T12:0${minute}:00.000Z`;
  const channel =
    '<channel source="plugin:claude-workspaces:claude-workspaces" event="comment">look</channel>';

  it('finds the last event the session heard, by channel and by typed line', () => {
    const line = (o: object) => JSON.stringify(o);
    const user = (minute: number, content: string) =>
      line({ type: 'user', timestamp: at(minute), message: { content } });
    expect(
      lastHeard([
        user(1, channel),
        user(2, 'New board activity: read each file in /data/lead/board-events you have not read'),
        line({
          type: 'attachment',
          timestamp: at(3),
          attachment: { type: 'queued_command', prompt: channel },
        }),
        user(4, `somebody quoted ${channel}`),
        line({ type: 'queue-operation', timestamp: at(5), content: channel }),
        'not json',
      ]),
    ).toEqual({ channelAt: Date.parse(at(3)), wakeAt: Date.parse(at(2)) });
    expect(lastHeard([user(1, 'hello')])).toEqual({ channelAt: null, wakeAt: null });
  });

  it('reads settings by name, the health state and a waiting inbox', () => {
    const home = dir('home');
    const root = dir('lead');
    mkdirSync(join(home, '.claude'));
    expect(leadFiles(0, home, root)).toEqual({
      settingsEnv: [],
      health: null,
      inboxMinutes: null,
      channelAt: null,
      wakeAt: null,
    });
    writeFileSync(
      join(home, '.claude', 'settings.json'),
      JSON.stringify({ env: { DISABLE_TELEMETRY: SECRET, OTHER: SECRET } }),
    );
    writeFileSync(join(root, 'lead-health.json'), '{"state":"down","why":"x"}');
    writeFileSync(join(root, 'board-inbox.md'), 'an event');
    utimesSync(join(root, 'board-inbox.md'), 1000, 1000);
    const files = leadFiles(1000_000 + 42 * 60_000, home, root);
    expect(files).toMatchObject({
      settingsEnv: ['DISABLE_TELEMETRY'],
      health: 'down',
      inboxMinutes: 42,
    });
    expect(JSON.stringify(files)).not.toContain(SECRET);
  });

  it('tells a clone from an empty one and a plain folder', () => {
    const work = dir('work');
    const git = (cwd: string, ...args: string[]) =>
      spawnSync('git', ['-c', 'user.name=Alice', '-c', 'user.email=alice@example.com', ...args], {
        cwd,
      });
    for (const name of ['full', 'empty']) {
      mkdirSync(join(work, name));
      git(join(work, name), 'init', '-q');
      git(join(work, name), 'remote', 'add', 'origin', `git@github.com:alice/${name}.git`);
    }
    git(join(work, 'full'), 'commit', '-q', '--allow-empty', '-m', 'one');
    mkdirSync(join(work, 'notes'));
    const found = checkouts([work, join(work, 'missing')]);
    expect(
      found
        .map((c) => [c.repo, c.empty, c.have.length])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    ).toEqual([
      ['alice/empty', true, 0],
      ['alice/full', false, 1],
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

describe('the command the Mac sends', () => {
  /** Runs it here with a stand-in `bun` that prints what it was asked to run. */
  function run(layout: { release: boolean; image: boolean }) {
    const root = dir('cmd');
    const [releases, image, bin, proc] = ['releases', 'app', 'bin', 'proc'].map((d) =>
      join(root, d),
    ) as [string, string, string, string];
    const put = (app: string) => {
      mkdirSync(join(app, 'infra/project-machine'), { recursive: true });
      writeFileSync(join(app, 'infra/project-machine/ready-probe.ts'), '');
    };
    mkdirSync(releases);
    mkdirSync(bin);
    if (layout.release) put(join(releases, COMMIT));
    if (layout.image) put(image);
    mkdirSync(join(proc, '31'), { recursive: true });
    writeFileSync(
      join(proc, '31', 'cmdline'),
      ['bun', 'run', `${releases}/${COMMIT}/packages/server/src/bin.ts`, '--port', ''].join('\0'),
    );
    writeFileSync(join(bin, 'bun'), '#!/bin/sh\necho "$*"\n', { mode: 0o755 });
    const r = spawnSync('sh', ['-c', probeCommand(60, { releases, image, proc })], {
      encoding: 'utf8',
      env: { PATH: `${bin}:/usr/bin:/bin` },
    });
    return { lines: r.stdout.trim().split('\n'), releases, image, stdout: r.stdout };
  }

  it('runs the probe of the release the server runs from, else the image’s', () => {
    const both = run({ release: true, image: true });
    expect(both.lines[1]).toBe(
      `${both.releases}/${COMMIT}/infra/project-machine/ready-probe.ts probe 60`,
    );
    const image = run({ release: false, image: true });
    expect(image.lines[1]).toBe(`${image.image}/infra/project-machine/ready-probe.ts probe 60`);
  });

  it('says so when the machine’s code has no probe', () => {
    expect(parseProbe(run({ release: false, image: false }).stdout)).toBe('no-probe');
  });

  it('takes nothing but the report from what comes back', () => {
    expect(parseProbe('Connecting...\n')).toBe('unreadable');
    expect(parseProbe('cw-ready-start\n[]\n')).toBe('unreadable');
    expect(parseProbe('cw-ready-start\n{"v":99}\n')).toBe('no-probe');
    const dressed = parseProbe(
      report({
        board: 'w-1\u001b]0;owned',
        clones: [{ repo: 'alice/x; rm', empty: false, fetch: null }],
        lead: {
          settingsEnv: [SECRET],
          health: 'running',
          inboxMinutes: null,
          channelAt: null,
          wakeAt: null,
        },
      }),
    );
    expect(dressed).toMatchObject({ board: null, clones: null, lead: { settingsEnv: [] } });
  });
});
