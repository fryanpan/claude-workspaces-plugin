/**
 * The Mac's half of the git relay, module by module: its config and secrets
 * (`git-relay/config.ts`), the ledger of pushes it sent (`ledger.ts`), the
 * pull request calls (`pull-request.ts`), the poll loop (`relay.ts`), and
 * the process itself (`relay-bin.ts`) started on a config of its own.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readProjectTokens } from '../../../scripts/git-proxy-projects.ts';
import { realGit } from '../src/git-push/git.ts';
import type { PushVerdict } from '../src/git-push/proxy-jobs.ts';
import {
  ensureProjectSecrets,
  loadGitRelayConfig,
  parseGitRelayConfig,
  readProjectSecret,
} from '../src/git-relay/config.ts';
import { JobRunner } from '../src/git-relay/jobs.ts';
import { PushLedger } from '../src/git-relay/ledger.ts';
import { findPullRequest, openPullRequest } from '../src/git-relay/pull-request.ts';
import { type RelayBoard, runGitRelay } from '../src/git-relay/relay.ts';
import { localSocketFetch } from '../src/outbound-fetch.ts';

const SHA = 'b'.repeat(40);
const REPO = 'Harborlight/notes';
const PROJECT = {
  baseUrl: 'https://riverbend-workspaces.example.test',
  workspaceId: 'w-riverbend',
  serviceToken: { clientId: 'riverbend.access', secretService: 'cw-riverbend-access' },
  repos: [{ repo: REPO, approval: true }],
};
const VERDICT: PushVerdict = {
  ok: true,
  sha: SHA,
  tip: null,
  subjects: [],
  upToDate: false,
  github: [],
  pushed: true,
  needsApproval: false,
  workflowApprovers: 'owner',
};

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'git-relay-units-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const config = (over: Record<string, unknown>, name = 'riverbend') =>
  JSON.stringify({ projects: { [name]: { ...PROJECT, ...over } } });

describe('the config', () => {
  it('reads a project', () => {
    expect(parseGitRelayConfig(config({}))).toMatchObject([
      { name: 'riverbend', workspaceId: 'w-riverbend', repos: [{ repo: REPO, approval: true }] },
    ]);
  });

  it.each([
    ['a name that climbs', config({}, '../x'), 'not a project name'],
    ['plain http', config({ baseUrl: 'http://riverbend.example.test' }), 'must be https'],
    ['a path on the origin', config({ baseUrl: `${PROJECT.baseUrl}/x` }), 'bare origin'],
    ['no proof for Access', config({ serviceToken: undefined }), 'needs a serviceToken'],
    ['repos as a string', config({ repos: REPO }), 'repos must be a list'],
    ['no projects', '{}', 'projects must be'],
  ])('refuses %s, and with it the whole file', (_why, text, error) => {
    const r = parseGitRelayConfig(text);
    expect('error' in r ? r.error : r).toContain(error);
  });

  it('refuses a file others can write', () => {
    const path = join(tmp(), 'git-relay.json');
    writeFileSync(path, config({}));
    chmodSync(path, 0o666);
    expect(loadGitRelayConfig(path)).toMatchObject({ error: expect.stringContaining('chmod 600') });
  });

  it('makes each secret once, private, and refuses one others can read', () => {
    const secrets = tmp();
    ensureProjectSecrets(secrets, 'riverbend');
    const token = readProjectSecret(secrets, 'riverbend', 'token');
    const key = readProjectSecret(secrets, 'riverbend', 'board-key');
    expect(token).toHaveLength(43);
    expect(key).not.toBe(token);
    ensureProjectSecrets(secrets, 'riverbend');
    expect(readProjectSecret(secrets, 'riverbend', 'board-key')).toBe(key);
    const hash = new Bun.CryptoHasher('sha256').update(key ?? '').digest('hex');
    const dir = join(secrets, 'riverbend');
    expect(readFileSync(join(dir, 'board-key.sha256'), 'utf8').trim()).toBe(hash);
    for (const f of readdirSync(dir)) expect(statSync(join(dir, f)).mode & 0o077).toBe(0);
    chmodSync(join(dir, 'token'), 0o644);
    expect(readProjectSecret(secrets, 'riverbend', 'token')).toBeNull();
  });

  it('gives the proxy each project’s token with that project’s repos, or nobody’s', () => {
    const dir = tmp();
    const path = join(dir, 'git-relay.json');
    const said: string[] = [];
    const read = () => readProjectTokens(path, join(dir, 's'), (l) => said.push(l));
    expect(read().size).toBe(0);
    writeFileSync(path, config({}), { mode: 0o600 });
    expect(read().size).toBe(0);
    ensureProjectSecrets(join(dir, 's'), 'riverbend');
    const token = readProjectSecret(join(dir, 's'), 'riverbend', 'token') ?? '';
    expect([...read()]).toEqual([
      [
        token,
        {
          name: 'project riverbend',
          repos: new Set([REPO.toLowerCase()]),
          gh: true,
          projects: [],
          remote: true,
        },
      ],
    ]);
    expect(said).toEqual([]);
    writeFileSync(path, '{');
    expect(read().size).toBe(0);
    expect(said).toHaveLength(1);
  });
});

describe('the ledger', () => {
  it('answers a job it sent, after a restart too, and no other', () => {
    const dir = join(tmp(), 'riverbend');
    new PushLedger(dir).put('one', VERDICT);
    expect(new PushLedger(dir).get('one')).toEqual(VERDICT);
    expect(new PushLedger(dir).get('two')).toBeNull();
    expect(statSync(join(dir, 'pushed.json')).mode & 0o077).toBe(0);
  });

  it('answers a repeated job without its bundle or GitHub, and not one with another branch', async () => {
    const dir = join(tmp(), 'riverbend');
    const id = 'c'.repeat(24);
    new PushLedger(dir).put(`${id} ${REPO.toLowerCase()} tide `, VERDICT);
    const jobs = new JobRunner({
      dir,
      rules: () => [{ repo: REPO, approval: false, workflowApprovers: 'owner' }],
      token: () => null,
      proxyUrl: 'http://127.0.0.1:1',
      api: () => Promise.reject(new Error('GitHub was asked')),
      runGit: realGit,
    });
    const job = { id, kind: 'push', repo: REPO, branch: 'tide' } as const;
    const gone = { ok: false, status: 502, error: 'no-bundle', message: '' } as const;
    expect(await jobs.push(job, async () => gone)).toEqual(VERDICT);
    expect(await jobs.push({ ...job, branch: 'ebb' }, async () => gone)).toEqual(gone);
    // And with a bundle but no proxy token, nothing is attempted.
    expect(await jobs.push({ ...job, branch: 'ebb' }, async () => null)).toMatchObject({
      error: 'no-credential',
    });
  });
});

describe('pull requests', () => {
  const at = { repo: REPO, branch: 'tide', token: 'fixture-project-token' };
  const url = `https://github.com/${REPO}/pull/4`;

  it('ignores a pull request for another branch or repo', async () => {
    const answer = (pulls: unknown) => async () => Response.json(pulls);
    const pr = (ref: string, html_url: string) => [{ html_url, head: { ref } }];
    expect(await findPullRequest(answer(pr('tide', url)), at)).toBe(url);
    expect(await findPullRequest(answer(pr('ebb', url)), at)).toBeNull();
    const elsewhere = 'https://github.com/Riverbend/notes/pull/4';
    expect(await findPullRequest(answer(pr('tide', elsewhere)), at)).toBeNull();
  });

  it('carries GitHub’s reason when it refuses', async () => {
    const refuse = async () => Response.json({ message: 'Not Found' }, { status: 404 });
    await expect(openPullRequest(refuse, at, { title: 'Tide', body: '' })).rejects.toThrow(
      'GitHub answered 404: Not Found',
    );
  });

  it('localSocketFetch reaches the socket, whatever host the address names', async () => {
    const path = join(tmp(), 'gh.sock');
    const server = Bun.serve({ unix: path, fetch: (req) => new Response(req.headers.get('host')) });
    try {
      const res = await localSocketFetch(path)('http://api.github.com/x', {});
      expect(await res.text()).toBe('api.github.com');
    } finally {
      await server.stop(true);
    }
  });
});

describe('the poll loop', () => {
  const project = {
    name: 'riverbend',
    baseUrl: PROJECT.baseUrl,
    workspaceId: 'w-riverbend',
    serviceToken: PROJECT.serviceToken,
    repos: [],
  };
  const board = (jobs: Partial<RelayBoard['jobs']> = {}): RelayBoard => ({
    project,
    key: 'riverbend-fixture-key',
    accessSecret: 'riverbend-fixture-access',
    jobs: {
      push: () => Promise.reject(new Error('not asked')),
      fetch: () => Promise.reject(new Error('not asked')),
      ...jobs,
    },
  });

  it('waits longer after each failure, logs one fault once, and shows both proofs', async () => {
    const stop = new AbortController();
    const waits: number[] = [];
    const logs: string[] = [];
    const sent: Headers[] = [];
    await runGitRelay(
      {
        board: board(),
        fetch: async (_url, init) => {
          sent.push(new Headers(init.headers));
          return new Response(null, { status: 502 });
        },
        log: (l) => logs.push(l),
        sleep: async (ms) => {
          waits.push(ms);
          if (waits.length === 8) stop.abort();
        },
      },
      stop.signal,
    );
    expect(waits).toEqual([1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000]);
    expect(logs).toEqual(['riverbend: the server answered 502; asking again']);
    expect(sent[0]?.get('authorization')).toBe('Bearer riverbend-fixture-key');
    expect(sent[0]?.get('cf-access-client-secret')).toBe('riverbend-fixture-access');
  });

  it('refuses a job it cannot read, and reports a failure without its words', async () => {
    const stop = new AbortController();
    const offers: unknown[] = [
      { job: { kind: 'push', id: '../x' } },
      { job: { id: 'd'.repeat(24), kind: 'fetch', repo: REPO, have: [] } },
    ];
    const results: string[] = [];
    const logs: string[] = [];
    await runGitRelay(
      {
        board: board({ fetch: () => Promise.reject(new Error('cannot open /Users/alice/x')) }),
        fetch: async (url, init) => {
          if (url.endsWith('/result')) {
            results.push(String(init.body));
            stop.abort();
            return new Response(null, { status: 200 });
          }
          const job = offers.shift();
          return job ? Response.json(job) : new Response(null, { status: 204 });
        },
        log: (l) => logs.push(l),
        sleep: () => new Promise<void>((r) => setImmediate(r)),
      },
      stop.signal,
    );
    expect(results).toHaveLength(1);
    expect(results[0]).toContain('relay-failed');
    expect(results[0]).not.toContain('alice');
    expect(logs.join('\n')).toContain('not a job');
  });

  it('stops reading a job that never ends', async () => {
    const stop = new AbortController();
    let dropped = false;
    const endless = new ReadableStream<Uint8Array<ArrayBuffer>>({
      pull: (c) => c.enqueue(new Uint8Array(64 * 1024)),
      cancel: () => {
        dropped = true;
      },
    });
    const logs: string[] = [];
    await runGitRelay(
      {
        board: board(),
        fetch: async () => new Response(endless),
        log: (l) => logs.push(l),
        sleep: async () => stop.abort(),
      },
      stop.signal,
    );
    expect(dropped).toBe(true);
    expect(logs.join('\n')).toContain('not a job');
  });

  it('takes at most 60 jobs a minute from a server that offers them without end', async () => {
    const stop = new AbortController();
    const waits: number[] = [];
    let offered = 0;
    await runGitRelay(
      {
        board: board({
          fetch: async () => ({ ok: false, status: 403, error: 'repo-not-listed', message: '' }),
        }),
        fetch: async (url) => {
          if (url.endsWith('/result')) return new Response(null, { status: 200 });
          offered += 1;
          const id = offered.toString(16).padStart(24, '0');
          return Response.json({ job: { id, kind: 'fetch', repo: REPO, have: [] } });
        },
        log: () => {},
        sleep: async (ms) => {
          waits.push(ms);
          stop.abort();
        },
      },
      stop.signal,
    );
    expect(offered).toBe(60);
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThan(0);
  });
});

describe('relay-bin.ts', () => {
  const BIN = join(import.meta.dir, '..', 'src', 'git-relay', 'relay-bin.ts');
  const start = (dir: string) =>
    Bun.spawn([process.execPath, BIN], {
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: dir,
        CW_GIT_RELAY_CONFIG: join(dir, 'git-relay.json'),
        CW_GIT_RELAY_SECRETS: join(dir, 's'),
        CW_GIT_RELAY_STATE: join(dir, 'state'),
      },
      stderr: 'pipe',
      stdout: 'ignore',
    });

  it('polls the server it is configured for, with that project’s key', async () => {
    const dir = tmp();
    const polled = Promise.withResolvers<{ path: string; auth: string | null }>();
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (req) => {
        polled.resolve({
          path: new URL(req.url).pathname,
          auth: req.headers.get('authorization'),
        });
        return new Response(null, { status: 204 });
      },
    });
    const baseUrl = `http://127.0.0.1:${server.port}`;
    writeFileSync(join(dir, 'git-relay.json'), config({ baseUrl, serviceToken: undefined }), {
      mode: 0o600,
    });
    ensureProjectSecrets(join(dir, 's'), 'riverbend');
    const child = start(dir);
    try {
      const key = readProjectSecret(join(dir, 's'), 'riverbend', 'board-key') ?? '';
      expect(await polled.promise).toEqual({
        path: '/workspaces/w-riverbend/git-proxy/next',
        auth: `Bearer ${key}`,
      });
      child.kill('SIGTERM');
      expect(await child.exited).toBe(0);
      const log = await new Response(child.stderr).text();
      expect(log).toContain('[git-relay] running: 1 project(s)');
      expect(log).not.toContain(key);
    } finally {
      child.kill();
      await server.stop(true);
    }
  }, 30_000);

  it('does not start without a key, or on a config it refuses', async () => {
    const dir = tmp();
    const run = async () => {
      const child = start(dir);
      const code = await child.exited;
      return `${code} ${await new Response(child.stderr).text()}`;
    };
    expect(await run()).toContain('1 [git-relay] refusing to start: cannot read');
    writeFileSync(
      join(dir, 'git-relay.json'),
      config({ baseUrl: 'http://127.0.0.1:1', serviceToken: undefined }),
      { mode: 0o600 },
    );
    expect(await run()).toContain('riverbend has no board-key');
  }, 30_000);
});
