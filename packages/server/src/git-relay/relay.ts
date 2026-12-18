/**
 * The git relay: the Mac's end of each project's GitHub proxy.
 *
 * For each project it holds one long poll open to that project's server
 * (`routes/git-proxy-link.ts`), does the jobs the polls bring (`jobs.ts`) and
 * posts the answers. It dials out and listens on nothing. It holds no GitHub
 * login: GitHub is reached through the proxy on loopback.
 *
 * A server that is down or refusing is asked again after a wait that doubles
 * to a minute, and its fault is logged once. Nothing logged carries a token,
 * a key, or text from the project machine beyond a checked repo and branch.
 */
import { rmSync } from 'node:fs';
import { readJson, saveBody } from '../git-push/body-file.ts';
import {
  FETCH_BRANCH_HEADER,
  FETCH_SHA_HEADER,
  type ProxyJob,
  type Refusal,
  parseJob,
} from '../git-push/proxy-jobs.ts';
import type { RelayProject } from './config.ts';
import type { FetchedFile, JobRunner } from './jobs.ts';

export type RelayFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface RelayBoard {
  project: RelayProject;
  /** What the project's server checks: its key, and the Access token if it has one. */
  key: string;
  accessSecret: string | null;
  jobs: Pick<JobRunner, 'push' | 'fetch'>;
}

export interface GitRelayDeps {
  board: RelayBoard;
  /** Reaches this project's server only, and follows no redirect. */
  fetch: RelayFetch;
  log?: (line: string) => void;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/** Longer than the server holds a poll (25s). */
const POLL_TIMEOUT_MS = 45_000;
const TRANSFER_TIMEOUT_MS = 300_000;
const MAX_WAIT_MS = 60_000;
/** A bundle the server took from its lead is at most this (`routes/git-push.ts`). */
const MAX_PUSH_BYTES = 64 * 1024 * 1024;
/** A job is names and a pull request's text; a hostile server's answer is not read past this. */
const MAX_JOB_BYTES = 1024 * 1024;
/**
 * Jobs taken from one server at once; past it, the answer is "busy". An
 * honest server offers fewer: `MAX_JOBS_PER_BOARD`, and the approved pushes.
 */
const MAX_WORKING = 30;
/**
 * Jobs taken from one server in a minute. Each may cost calls on the owner's
 * GitHub quota and a log line, and a hostile server can offer them without end.
 */
const MAX_JOBS_PER_MINUTE = 60;

const realSleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
    if (signal.aborted) done();
  });

const failure = (error: string, message: string): Refusal => ({
  ok: false,
  status: 502,
  error,
  message,
});

/** Serve one project until `signal` aborts. */
export async function runGitRelay(deps: GitRelayDeps, signal: AbortSignal): Promise<void> {
  const { board } = deps;
  const { project } = board;
  const sleep = deps.sleep ?? realSleep;
  const log = (line: string) =>
    (deps.log ?? ((l) => console.error(`[git-relay] ${l}`)))(`${project.name}: ${line}`);
  const base = `${project.baseUrl}/workspaces/${encodeURIComponent(project.workspaceId)}/git-proxy`;
  const headers: Record<string, string> = {
    authorization: `Bearer ${board.key}`,
    ...(project.serviceToken && board.accessSecret
      ? {
          'cf-access-client-id': project.serviceToken.clientId,
          'cf-access-client-secret': board.accessSecret,
        }
      : {}),
  };
  const call = (path: string, init: RequestInit, timeout: number) =>
    deps.fetch(`${base}/${path}`, {
      ...init,
      headers: { ...headers, ...(init.headers as Record<string, string> | undefined) },
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
    });

  const working = new Set<string>();

  const answer = async (id: string, body: unknown) => {
    const res = await call(
      `jobs/${id}/result`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
      TRANSFER_TIMEOUT_MS,
    );
    if (!res.ok) log(`job ${id}: the server took no answer (${res.status})`);
  };

  const download = async (id: string, path: string): Promise<Refusal | null> => {
    const res = await call(`jobs/${id}/bundle`, {}, TRANSFER_TIMEOUT_MS);
    const size = res.ok ? await saveBody(res.body, path, MAX_PUSH_BYTES) : 0;
    if (typeof size === 'number' && size > 0) return null;
    return failure('no-bundle', 'the bundle did not arrive');
  };

  const upload = async (id: string, file: FetchedFile) => {
    try {
      const res = await call(
        `jobs/${id}/bundle`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/octet-stream',
            [FETCH_SHA_HEADER]: file.sha,
            [FETCH_BRANCH_HEADER]: file.branch,
          },
          body: Bun.file(file.path),
        },
        TRANSFER_TIMEOUT_MS,
      );
      if (res.ok) return;
      log(`job ${id}: the server took no bundle (${res.status})`);
      // 404: nobody waits for it. Anything else would be offered again as it is.
      if (res.status !== 404) {
        await answer(id, failure('fetch-not-taken', 'the server did not take the bundle'));
      }
    } finally {
      rmSync(file.path, { force: true });
    }
  };

  const work = async (job: ProxyJob, what: string) => {
    try {
      return job.kind === 'push'
        ? await board.jobs.push(job, (path) => download(job.id, path))
        : await board.jobs.fetch(job);
    } catch (err) {
      // The message may name this Mac's paths, so it stays in this log.
      log(`${what}: failed: ${err instanceof Error ? err.message : String(err)}`);
      return failure('relay-failed', 'the relay on the Mac failed; its log says why');
    }
  };

  const run = async (job: ProxyJob) => {
    const what = `${job.kind} ${job.repo} ${job.branch ?? '(default branch)'}`;
    const r = await work(job, what);
    if (!r.ok) log(`${what}: refused, ${r.error}`);
    else if ('needsApproval' in r && r.needsApproval) log(`${what}: waits for approval`);
    else log(`${what}: done`);
    try {
      if (r.ok && 'path' in r) await upload(job.id, r);
      else await answer(job.id, r);
    } catch (err) {
      // No other answer is sent in its place: once this job is not named in a
      // poll the server offers it again, and a push that landed is answered
      // from the ledger.
      log(`${what}: not delivered: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      working.delete(job.id);
    }
  };

  const take = (raw: unknown) => {
    const job = parseJob((raw as { job?: unknown } | null)?.job);
    if (!job) throw new Error('the server sent something that is not a job');
    if (working.has(job.id)) return;
    if (working.size >= MAX_WORKING) {
      void answer(job.id, {
        ok: false,
        status: 429,
        error: 'proxy-busy',
        message: 'the relay on the Mac is busy; ask again later',
      }).catch(() => undefined);
      return;
    }
    working.add(job.id);
    void run(job);
  };

  const taken: number[] = [];
  let wait = 0;
  let fault = '';
  while (!signal.aborted) {
    const started = performance.now();
    let empty = false;
    try {
      const q = working.size > 0 ? `?working=${[...working].join(',')}` : '';
      const res = await call(`next${q}`, {}, POLL_TIMEOUT_MS);
      if (res.status === 204) empty = true;
      else if (res.status === 200) take(await readJson(res.body, MAX_JOB_BYTES));
      else throw new Error(`the server answered ${res.status}`);
      if (fault || wait > 0) log('connected again');
      wait = 0;
      fault = '';
    } catch (err) {
      if (signal.aborted) return;
      const why = err instanceof Error ? err.message : String(err);
      if (why !== fault) log(`${why}; asking again`);
      fault = why;
      wait = Math.min(MAX_WAIT_MS, Math.max(1000, wait * 2));
      await sleep(wait, signal);
      continue;
    }
    // A server that ends every poll at once would otherwise be asked in a loop.
    if (empty && performance.now() - started < 1000) await sleep(1000, signal);
    if (empty) continue;
    taken.push(started);
    if (taken.length < MAX_JOBS_PER_MINUTE) continue;
    const early = (taken.shift() ?? 0) + 60_000 - performance.now();
    if (early > 0) await sleep(early, signal);
  }
}
