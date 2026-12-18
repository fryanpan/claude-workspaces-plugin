#!/usr/bin/env bun
/**
 * The last half of CI's `ci` job: wait for the run's other jobs and say
 * whether every one of them passed.
 *
 * `ci` is the one check branch protection on main requires, so this is the
 * merge gate. It used to be a job with `needs:`, which GitHub starts only
 * when the others have ended, and then it had to find a runner: 7s in the
 * middle run of 65 on 18 Dec 2026, 44s or more in a tenth of them. Now `ci`
 * starts with the run, does the static gates, and asks GitHub about the rest.
 *
 * A FALSE GREEN IS THE WORST THING THIS CAN DO, so green needs proof and
 * everything else is red or still waiting:
 *
 *   - The jobs are named in EXPECTED_JOBS, not read from the answer: a job
 *     GitHub never started is absent from the answer, and absence must not
 *     read as a pass. `bun run verify:parity` fails when this table and
 *     ci.yml differ.
 *   - Only `completed` with the conclusion `success` counts. Failed,
 *     cancelled, skipped, timed out, neutral and any word GitHub adds later
 *     are red, and so is a job this table does not name.
 *   - It reads the jobs of THIS attempt. GitHub's answer for a second attempt
 *     holds the jobs that were run again and copies of those that were not,
 *     so the first attempt's failure cannot linger and its pass cannot stand
 *     in for a job now being run again.
 *   - The exit code is 1 from the first line and becomes 0 in one place.
 *
 * RE-RUNNING. `ci` fails when a shard does, so "Re-run failed jobs" runs both
 * again. Re-running one shard alone leaves `ci` red: run `ci` again too.
 *
 *   bun run scripts/ci-wait.ts                  wait, then exit 0 or 1
 *   bun run scripts/ci-wait.ts --shards client  how many shards a job has
 */

/** Every job `ci` waits for, and its number of shards (null: not a matrix). */
export const EXPECTED_JOBS: Record<string, number | null> = {
  'gates-build': null,
  client: 6,
  'client-browser': 10,
  server: 4,
  'server-core': 4,
  'client-browser-core': 10,
};

/** This job's own name, which is in GitHub's answer and is still running. */
export const OWN_JOB = 'ci';

/** How long a job may be absent from the answer before it counts as missing. */
const MISSING_GRACE_MS = 60_000;
/** Nobody gets a green from GitHub being down; red after this long of errors. */
const ERROR_LIMIT_MS = 5 * 60_000;
/** Above the longest job timeout in ci.yml plus a long wait for a runner. */
const DEADLINE_MS = 40 * 60_000;
/** The repository's token has 1,000 requests an hour across all its runs. */
const POLL_MS = 3_000;
/** A job with no runner yet is at least this far from finishing. */
const POLL_QUEUED_MS = 10_000;

/** What the decision reads of one job in GitHub's answer. */
export interface JobAnswer {
  name: string;
  status: string;
  conclusion: string | null;
  run_attempt: number;
}

export type Decision =
  | { state: 'green' }
  | { state: 'red'; problems: string[] }
  | { state: 'waiting'; pending: string[]; missing: string[]; queued: boolean };

/** The names GitHub gives the jobs: `server (1)` for a shard, or the bare id. */
export function expectedJobNames(table: Record<string, number | null> = EXPECTED_JOBS): string[] {
  return Object.entries(table).flatMap(([id, shards]) =>
    shards === null ? [id] : Array.from({ length: shards }, (_, i) => `${id} (${i + 1})`),
  );
}

/**
 * Green, red or not known yet, from one answer.
 *
 * Red as soon as one job is, whatever the others are doing. An absent job is
 * only `missing` here; `waitForJobs` turns that red once the grace is over,
 * because GitHub lists a new attempt's jobs a few at a time: a recorded
 * re-run answered with 12 of its 36 jobs, then 24, then all of them.
 */
export function decide(jobs: JobAnswer[], expected: string[]): Decision {
  const problems: string[] = [];
  const pending: string[] = [];
  const missing: string[] = [];
  let queued = false;
  if (expected.length === 0) problems.push('no job is expected, so nothing would be checked');

  for (const name of expected) {
    const named = jobs.filter((j) => j.name === name);
    const attempt = Math.max(...named.map((j) => j.run_attempt));
    const latest = named.filter((j) => j.run_attempt === attempt);
    if (latest.length === 0) missing.push(name);
    // Two jobs of one name in one attempt should not happen. Each must pass.
    for (const job of latest) {
      if (job.status !== 'completed') {
        pending.push(name);
        if (job.status !== 'in_progress') queued = true;
      } else if (job.conclusion !== 'success') {
        problems.push(`${name}: ${job.conclusion ?? 'completed with no conclusion'}`);
      }
    }
  }
  const known = new Set([...expected, OWN_JOB]);
  for (const name of new Set(jobs.map((j) => j.name))) {
    if (!known.has(name)) problems.push(`${name}: not a job scripts/ci-wait.ts expects`);
  }

  if (problems.length > 0) return { state: 'red', problems };
  if (pending.length > 0 || missing.length > 0)
    return { state: 'waiting', pending, missing, queued };
  return { state: 'green' };
}

/** One page of GitHub's answer, checked, or a throw: never a partial list. */
export function readPage(body: unknown): { total: number; jobs: JobAnswer[] } {
  const page = body as { total_count?: unknown; jobs?: unknown } | null;
  if (typeof page?.total_count !== 'number' || !Array.isArray(page.jobs))
    throw new Error('the answer is not a list of jobs');
  const jobs = page.jobs.map((raw: unknown): JobAnswer => {
    const job = raw as Partial<JobAnswer> | null;
    if (
      typeof job?.name !== 'string' ||
      typeof job.status !== 'string' ||
      typeof job.run_attempt !== 'number' ||
      (job.conclusion !== null && typeof job.conclusion !== 'string')
    )
      throw new Error('a job in the answer has no name, status, conclusion or attempt');
    const { name, status, conclusion, run_attempt } = job as JobAnswer;
    return { name, status, conclusion, run_attempt };
  });
  return { total: page.total_count, jobs };
}

export type FetchPage = (page: number) => Promise<unknown>;

/** Every job of the attempt. Throws when GitHub says there are more than it gave. */
export async function listJobs(fetchPage: FetchPage): Promise<JobAnswer[]> {
  const jobs: JobAnswer[] = [];
  for (let n = 1; ; n++) {
    const page = readPage(await fetchPage(n));
    jobs.push(...page.jobs);
    if (jobs.length === page.total) return jobs;
    if (page.jobs.length === 0 || jobs.length > page.total)
      throw new Error(`GitHub counts ${page.total} jobs and listed ${jobs.length}`);
  }
}

export interface WaitDeps {
  fetchPage: FetchPage;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  log: (line: string) => void;
}

/** Poll until the answer is green (true) or red (false). */
export async function waitForJobs(expected: string[], deps: WaitDeps): Promise<boolean> {
  const { now, log } = deps;
  const started = now();
  let lastAnswer = started;
  let lastLine = '';
  for (;;) {
    let pause = POLL_MS;
    try {
      const decision = decide(await listJobs(deps.fetchPage), expected);
      lastAnswer = now();
      if (decision.state === 'green') {
        log(`all ${expected.length} jobs passed`);
        return true;
      }
      if (decision.state === 'red') {
        for (const p of decision.problems) log(`::error::${p}`);
        return false;
      }
      const { pending, missing, queued } = decision;
      if (missing.length > 0 && now() - started >= MISSING_GRACE_MS) {
        for (const name of missing) log(`::error::${name}: missing from this run`);
        return false;
      }
      const left = [...pending, ...missing];
      const names = left.length <= 6 ? `: ${left.join(', ')}` : '';
      const line = `waiting for ${left.length} job(s)${names}`;
      if (line !== lastLine) log(line);
      lastLine = line;
      if (queued) pause = POLL_QUEUED_MS;
    } catch (err) {
      log(`could not read the jobs: ${err instanceof Error ? err.message : String(err)}`);
      if (now() - lastAnswer >= ERROR_LIMIT_MS) {
        log('::error::GitHub has not answered for five minutes, so no job is known to have passed');
        return false;
      }
      pause = POLL_QUEUED_MS;
    }
    if (now() - started >= DEADLINE_MS) {
      log('::error::gave up waiting: a job never finished');
      return false;
    }
    await deps.sleep(pause);
  }
}

/** Reads one page of this run's attempt, from the variables Actions sets. */
export function githubFetcher(
  env: Record<string, string | undefined>,
  fetchImpl: (url: string, init: RequestInit) => Promise<Response> = fetch,
): FetchPage {
  const need = (name: string): string => {
    const value = env[name];
    if (!value) throw new Error(`${name} is not set`);
    return value;
  };
  const api = env.GITHUB_API_URL || 'https://api.github.com';
  const run = `${need('GITHUB_REPOSITORY')}/actions/runs/${need('GITHUB_RUN_ID')}`;
  const url = `${api}/repos/${run}/attempts/${need('GITHUB_RUN_ATTEMPT')}/jobs?per_page=100`;
  const headers = {
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${need('GH_TOKEN')}`,
    'x-github-api-version': '2022-11-28',
  };
  return async (page) => {
    const res = await fetchImpl(`${url}&page=${page}`, {
      headers,
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
    return res.json();
  };
}

if (import.meta.main) {
  // Red until proven green: a crash, or a promise that never settles and lets
  // the process drain, must not exit 0.
  process.exitCode = 1;
  const at = process.argv.indexOf('--shards');
  if (at !== -1) {
    const shards = EXPECTED_JOBS[process.argv[at + 1] ?? ''];
    if (typeof shards === 'number') {
      console.log(shards);
      process.exitCode = 0;
    } else console.error('--shards takes the name of a job that has shards');
  } else if (
    await waitForJobs(expectedJobNames(), {
      fetchPage: githubFetcher(process.env),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      now: () => performance.now(),
      log: (line) => console.log(line),
    })
  ) {
    process.exitCode = 0;
  }
}
