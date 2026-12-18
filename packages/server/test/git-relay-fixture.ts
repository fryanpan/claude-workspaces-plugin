/**
 * A project machine, the Mac and GitHub, for the git relay's tests.
 *
 *  - the PROJECT MACHINE is `startPushWorld`'s server: a board with a relay
 *    key, no repo of its own, and a credential that throws if it is asked for;
 *  - the MAC is the real git proxy and gh proxy (`scripts/`) holding a fake
 *    login, and the relay's own loop and job runner over real `git`;
 *  - GITHUB is `startFakeGithub` over the same bare repositories, plus a REST
 *    and GraphQL stand-in. Both refuse a request without the fake login.
 *
 * Two projects are configured, `riverbend` (the board under test) and
 * `saltmarsh`, with different lists, so one's secrets can be tried as the
 * other's. Nothing here reaches GitHub, launchd or a Keychain.
 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGhProxy } from '../../../scripts/gh-proxy-server.ts';
import { credentialForms } from '../../../scripts/git-proxy-lib.ts';
import { readProjectTokens } from '../../../scripts/git-proxy-projects.ts';
import { createGitProxy } from '../../../scripts/git-proxy-server.ts';
import { type FakeGithub, startFakeGithub } from '../../../scripts/git-proxy-test-upstream.ts';
import type { RepoRule } from '../src/git-push/policy.ts';
import type { ProxyLinkTimings } from '../src/git-push/proxy-link.ts';
import {
  ensureProjectSecrets,
  loadGitRelayConfig,
  readProjectSecret,
} from '../src/git-relay/config.ts';
import { JobRunner } from '../src/git-relay/jobs.ts';
import { type RelayFetch, runGitRelay } from '../src/git-relay/relay.ts';
import { configuredHostFetch, localSocketFetch } from '../src/outbound-fetch.ts';
import { type PushWorld, startPushWorld } from './git-push-fixture.ts';
import { waitFor } from './wait-for.ts';

/** Not a credential: the value every test looks for where it must not be. */
export const FAKE_LOGIN = 'fake-owner-login-for-tests-only-41d7e8b3';

export const LISTED = 'Harborlight/notes';
export const APPROVAL = 'Harborlight/approvals';
export const UNLISTED = 'Riverbend/notes';

type RepoEntry = Partial<RepoRule> & { repo: string };

export interface OpenedPull {
  repo: string;
  head: string;
  base: string;
  title: string;
  body: string;
  url: string;
}

export interface RelayWorld {
  w: PushWorld;
  github: FakeGithub;
  /** Pull requests the stand-in opened, and every call it answered. */
  pulls: OpenedPull[];
  apiCalls: string[];
  /** Make the stand-in refuse to open one, with this message. */
  refusePulls: (message: string | null) => void;
  proxyUrl: string;
  ghSocket: string;
  configPath: string;
  secrets: string;
  state: string;
  /** Rewrite `riverbend`'s repo list, as the operator editing the file would. */
  setRepos: (repos: RepoEntry[]) => void;
  /** A project's secret, for a test that presents it itself. */
  secret: (project: 'riverbend' | 'saltmarsh', which: 'token' | 'board-key') => string;
  /** The Mac's relay, dialled out. Resolves once the server counts it on line. */
  startRelay: (wrap?: (fetch: RelayFetch) => RelayFetch) => Promise<void>;
  stopRelay: () => Promise<void>;
  /** One request as the relay makes it, for a test that plays the relay by hand. */
  asRelay: (path: string, init?: RequestInit) => Promise<Response>;
  /** Pushes GitHub was sent, by path. */
  sentPushes: () => string[];
  logs: string[];
  /** Files under the server's data dir and the Mac's state that hold the login in any form. */
  filesWithLogin: () => string[];
  stop: () => Promise<void>;
}

export const hasLogin = (text: string): boolean =>
  credentialForms(FAKE_LOGIN).some((f) => text.includes(f));

const listen = (server: http.Server, at: number | string) =>
  new Promise<void>((resolve) => {
    if (typeof at === 'string') server.listen(at, () => resolve());
    else server.listen(at, '127.0.0.1', () => resolve());
  });

const REPOS: RepoEntry[] = [{ repo: LISTED }, { repo: APPROVAL, approval: true }];

/** GitHub's REST and GraphQL, for the calls opening a pull request makes. */
function startFakeApi(state: { pulls: OpenedPull[]; calls: string[]; refuse: string | null }) {
  const nodeId = (repo: string) => `R_${Buffer.from(repo.toLowerCase()).toString('hex')}`;
  const repoOf = (id: string) => Buffer.from(id.slice(2), 'hex').toString('utf8');
  return Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url);
      if (req.headers.get('authorization') !== `token ${FAKE_LOGIN}`)
        return Response.json({ message: 'Bad credentials' }, { status: 401 });
      state.calls.push(`${req.method} ${url.pathname}`);
      if (url.pathname === '/graphql') {
        const { query, variables } = (await req.json()) as {
          query: string;
          variables: { ids?: string[]; input?: Record<string, string> };
        };
        if (query.includes('GhProxyNodes')) {
          const nodes = (variables.ids ?? []).map((id) => ({
            __typename: 'Repository',
            nameWithOwner: repoOf(id),
          }));
          return Response.json({ data: { nodes } });
        }
        if (state.refuse) return Response.json({ errors: [{ message: state.refuse }] });
        const i = variables.input ?? {};
        const repo = repoOf(i.repositoryId ?? '');
        const pull: OpenedPull = {
          repo,
          head: i.headRefName ?? '',
          base: i.baseRefName ?? '',
          title: i.title ?? '',
          body: i.body ?? '',
          url: `https://github.com/${repo}/pull/${state.pulls.length + 1}`,
        };
        state.pulls.push(pull);
        return Response.json({
          data: { createPullRequest: { pullRequest: { id: 'PR_1', url: pull.url } } },
        });
      }
      const m = /^\/repos\/([^/]+\/[^/]+)(\/pulls)?$/.exec(url.pathname);
      const repo = m?.[1]?.toLowerCase();
      if (!repo) return Response.json({ message: 'Not Found' }, { status: 404 });
      if (!m?.[2]) return Response.json({ node_id: nodeId(repo), default_branch: 'main' });
      const head = url.searchParams.get('head')?.split(':')[1];
      return Response.json(
        state.pulls
          .filter((p) => p.repo === repo && p.head === head)
          .map((p) => ({ html_url: p.url, head: { ref: p.head } })),
      );
    },
  });
}

export async function startRelayWorld(
  opts: { repos?: RepoEntry[]; proxyTimings?: ProxyLinkTimings; approvedRetryMs?: number } = {},
): Promise<RelayWorld> {
  const mac = mkdtempSync(join(tmpdir(), 'git-relay-mac-'));
  const secrets = join(mac, 'git-relay');
  const state = join(mac, 'state');
  const configPath = join(mac, 'git-relay.json');
  const hashOf = (project: string) =>
    readFileSync(join(ensureProjectSecrets(secrets, project), 'board-key.sha256'), 'utf8').trim();
  hashOf('saltmarsh');

  const w = await startPushWorld(
    (board) => ({ boards: { [board]: { proxy: { keySha256: hashOf('riverbend') }, repos: [] } } }),
    {
      gitPush: {
        credential: async () => {
          throw new Error('the project machine was asked for a GitHub credential');
        },
        ...(opts.proxyTimings ? { proxyTimings: opts.proxyTimings } : {}),
        ...(opts.approvedRetryMs ? { approvedRetryMs: opts.approvedRetryMs } : {}),
      },
    },
  );
  const setRepos = (repos: RepoEntry[]) =>
    writeFileSync(
      configPath,
      JSON.stringify({
        projects: {
          riverbend: { baseUrl: w.base, workspaceId: w.board, repos },
          saltmarsh: {
            baseUrl: w.base,
            workspaceId: 'w-saltmarsh',
            repos: [{ repo: UNLISTED }],
          },
        },
      }),
      { mode: 0o600 },
    );
  setRepos(opts.repos ?? REPOS);

  const logs: string[] = [];
  const log = (line: string) => void logs.push(line);
  const github = await startFakeGithub(w.upstreamRoot, FAKE_LOGIN);
  const api = { pulls: [] as OpenedPull[], calls: [] as string[], refuse: null as string | null };
  const apiServer = startFakeApi(api);
  const leads = () => readProjectTokens(configPath, secrets, log);
  const gitProxy = createGitProxy({
    credential: FAKE_LOGIN,
    upstream: github.url,
    api: `${github.url}/api`,
    leads,
    log,
  });
  const ghProxy = createGhProxy({
    credential: FAKE_LOGIN,
    api: `http://127.0.0.1:${apiServer.port}`,
    leads,
    log,
  });
  await listen(gitProxy, 0);
  const ghSocket = join(w.socketDir, '..', 'gh.sock');
  await listen(ghProxy, ghSocket);
  const proxyUrl = `http://127.0.0.1:${(gitProxy.address() as AddressInfo).port}`;

  const secret: RelayWorld['secret'] = (project, which) => {
    const v = readProjectSecret(secrets, project, which);
    if (!v) throw new Error(`no ${which} for ${project}`);
    return v;
  };
  let running: { stop: AbortController; done: Promise<void> } | null = null;

  const world: RelayWorld = {
    w,
    github,
    pulls: api.pulls,
    apiCalls: api.calls,
    refusePulls: (message) => {
      api.refuse = message;
    },
    proxyUrl,
    ghSocket,
    configPath,
    secrets,
    state,
    setRepos,
    secret,
    startRelay: async (wrap = (f) => f) => {
      const projects = loadGitRelayConfig(configPath);
      if ('error' in projects) throw new Error(projects.error);
      const project = projects.find((p) => p.name === 'riverbend');
      if (!project) throw new Error('riverbend is not configured');
      const jobs = new JobRunner({
        dir: join(state, project.name),
        proxyUrl,
        api: localSocketFetch(ghSocket),
        token: () => readProjectSecret(secrets, project.name, 'token'),
        rules: () => {
          const now = loadGitRelayConfig(configPath);
          if ('error' in now) return null;
          return now.find((p) => p.name === project.name)?.repos ?? [];
        },
      });
      const stop = new AbortController();
      const done = runGitRelay(
        {
          board: { project, key: secret('riverbend', 'board-key'), accessSecret: null, jobs },
          fetch: wrap(configuredHostFetch([project.baseUrl])),
          log,
          // The waits between failed or empty polls are the relay's own pacing.
          sleep: () => new Promise<void>((r) => setImmediate(r)),
        },
        stop.signal,
      );
      running = { stop, done };
      // A fetch off the list goes all the way to the Mac and no further.
      await waitFor(
        async () => {
          const res = await w.onSocket(`/workspaces/${w.board}/git/fetch?repo=Saltmarsh/none`);
          await res.text();
          return res.status !== 503;
        },
        { timeout: 20_000, describe: 'the relay is on line' },
      );
    },
    stopRelay: async () => {
      running?.stop.abort();
      await running?.done;
      running = null;
    },
    asRelay: (path, init = {}) =>
      w.overTcp(`/workspaces/${w.board}/git-proxy/${path}`, {
        ...init,
        headers: {
          authorization: `Bearer ${secret('riverbend', 'board-key')}`,
          ...(init.headers as Record<string, string> | undefined),
        },
      }),
    sentPushes: () =>
      github.seen
        .filter((r) => r.method === 'POST' && r.url.endsWith('/git-receive-pack'))
        .map((r) => r.url),
    logs,
    filesWithLogin: () => {
      const out: string[] = [];
      for (const root of [w.dataDir, mac])
        for (const e of readdirSync(root, { recursive: true, withFileTypes: true })) {
          const path = join(e.parentPath, e.name);
          if (e.isFile() && hasLogin(readFileSync(path, 'latin1'))) out.push(path);
        }
      return out;
    },
    stop: async () => {
      await world.stopRelay();
      for (const s of [gitProxy, ghProxy]) {
        s.closeAllConnections();
        await new Promise<void>((r) => s.close(() => r()));
      }
      await github.close();
      await apiServer.stop(true);
      await w.stop();
      rmSync(mac, { recursive: true, force: true });
    },
  };
  mkdirSync(state, { recursive: true, mode: 0o700 });
  return world;
}

/** A push body with a pull request's text ahead of the bundle (`&pr=1`). */
export function withPull(pull: { title: string; body: string }, bundle: ArrayBuffer): Blob {
  return new Blob([`${JSON.stringify(pull)}\n`, bundle]);
}
