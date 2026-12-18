import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  EXPECTED_JOBS,
  type JobAnswer,
  decide,
  expectedJobNames,
  githubFetcher,
  listJobs,
  readPage,
  waitForJobs,
} from './ci-wait.ts';

/**
 * GitHub's own answers, recorded on 18 Dec 2026 (the failures from probe runs
 * on a draft pull request) and cut down to the four fields the decision
 * reads. The table is the shape the workflow had that day, so a later change
 * to the shards does not touch these cases.
 */
const THAT_DAY = expectedJobNames({
  'gates-build': null,
  client: 6,
  'client-browser': 10,
  server: 4,
  'server-core': 4,
  'client-browser-core': 10,
});

interface Answer {
  total_count: number;
  jobs: JobAnswer[];
}

function recorded(name: string): Answer {
  return JSON.parse(
    readFileSync(new URL(`./fixtures/ci-wait/${name}.json`, import.meta.url), 'utf8'),
  ) as Answer;
}

const job = (name: string, over: Partial<JobAnswer> = {}): JobAnswer => ({
  name,
  status: 'completed',
  conclusion: 'success',
  run_attempt: 1,
  ...over,
});

describe('decide, on recorded answers', () => {
  it('is green when every job passed, whatever this job itself is doing', () => {
    const { jobs } = recorded('all-green');
    expect(jobs.find((j) => j.name === 'ci')?.status).toBe('in_progress');
    expect(decide(jobs, THAT_DAY)).toEqual({ state: 'green' });
  });

  it('is red at the first failure, with other jobs still running and queued', () => {
    const { jobs } = recorded('one-failed');
    expect(jobs.some((j) => j.status === 'in_progress' && j.name !== 'ci')).toBe(true);
    expect(jobs.some((j) => j.status === 'queued')).toBe(true);
    expect(decide(jobs, THAT_DAY)).toEqual({ state: 'red', problems: ['client (3): failure'] });
  });

  it('is red when a job was cancelled', () => {
    expect(decide(recorded('one-cancelled').jobs, THAT_DAY)).toEqual({
      state: 'red',
      problems: ['server (2): cancelled'],
    });
  });

  it('is red when a job was skipped', () => {
    expect(decide(recorded('one-skipped').jobs, THAT_DAY)).toEqual({
      state: 'red',
      problems: ['gates-build: skipped'],
    });
  });

  it('names a missing job, and is not green without it', () => {
    expect(decide(recorded('one-missing').jobs, THAT_DAY)).toEqual({
      state: 'waiting',
      pending: [],
      missing: ['client (6)'],
      queued: false,
    });
  });

  it('waits for a job still queued', () => {
    const decision = decide(recorded('queued').jobs, THAT_DAY);
    expect(decision).toMatchObject({ state: 'waiting', missing: [], queued: true });
  });

  it('waits for the one job being run again, beside copies of the rest', () => {
    const { jobs } = recorded('rerun-waiting');
    const decision = decide(jobs, THAT_DAY);
    expect(decision).toMatchObject({ state: 'waiting', pending: ['client (3)'], missing: [] });
  });

  it('is green once the job run again passed', () => {
    expect(decide(recorded('rerun-green').jobs, THAT_DAY)).toEqual({ state: 'green' });
  });

  it('is not green while GitHub is still listing the jobs of a re-run', () => {
    // 12 of the 36 jobs: all but `ci` and the one run again had passed.
    const { total_count, jobs } = recorded('rerun-partial');
    expect(total_count).toBe(jobs.length);
    const decision = decide(jobs, THAT_DAY);
    expect(decision.state).toBe('waiting');
    expect(decision.state === 'waiting' && decision.missing.length).toBeGreaterThan(20);
  });

  it('takes the latest attempt when one answer holds both', () => {
    const first = recorded('rerun-first').jobs;
    const again = recorded('rerun-green').jobs;
    expect(decide(first, THAT_DAY).state).toBe('red');
    expect(decide([...first, ...again], THAT_DAY)).toEqual({ state: 'green' });
    expect(decide([...again, ...first], THAT_DAY)).toEqual({ state: 'green' });
    // And the other way round: an old pass does not stand in for a new run.
    const waiting = recorded('rerun-waiting').jobs;
    const oldPass = jobsAs(first, 'client (3)', { conclusion: 'success' });
    expect(decide([...oldPass, ...waiting], THAT_DAY).state).toBe('waiting');
  });
});

function jobsAs(jobs: JobAnswer[], name: string, over: Partial<JobAnswer>): JobAnswer[] {
  return jobs.map((j) => (j.name === name ? { ...j, ...over } : j));
}

describe('decide', () => {
  it('takes only `success` for a pass', () => {
    for (const conclusion of [
      'failure',
      'cancelled',
      'skipped',
      'timed_out',
      'neutral',
      'stale',
      'action_required',
      'startup_failure',
      'a word GitHub has not invented yet',
      '',
      null,
    ]) {
      expect(decide([job('a', { conclusion })], ['a']).state, String(conclusion)).toBe('red');
    }
  });

  it('does not read a conclusion off a job that has not completed', () => {
    for (const status of ['queued', 'in_progress', 'waiting', 'pending', 'requested']) {
      expect(decide([job('a', { status })], ['a']).state, status).toBe('waiting');
    }
  });

  it('needs both of two jobs that share a name and an attempt', () => {
    expect(decide([job('a'), job('a', { conclusion: 'failure' })], ['a']).state).toBe('red');
    expect(decide([job('a', { conclusion: 'failure' }), job('a')], ['a']).state).toBe('red');
  });

  it('is red for a job nobody expected, even a passing one', () => {
    expect(decide([job('a'), job('b')], ['a'])).toEqual({
      state: 'red',
      problems: ['b: not a job scripts/ci-wait.ts expects'],
    });
  });

  it('is never green over nothing', () => {
    expect(decide([], []).state).toBe('red');
    expect(decide([], ['a']).state).toBe('waiting');
  });
});

describe('expectedJobNames', () => {
  it('names shards the way GitHub does', () => {
    expect(expectedJobNames({ one: null, many: 2 })).toEqual(['one', 'many (1)', 'many (2)']);
  });

  it('does not expect this job to wait for itself', () => {
    expect(Object.keys(EXPECTED_JOBS)).not.toContain('ci');
  });
});

describe('listJobs', () => {
  it('reads every page', async () => {
    const pages = [[job('a'), job('b')], [job('c')]];
    const got = await listJobs(async (n) => ({ total_count: 3, jobs: pages[n - 1] }));
    expect(got.map((j) => j.name)).toEqual(['a', 'b', 'c']);
  });

  it('throws rather than answering with part of the list', async () => {
    const short = async (n: number) => ({ total_count: 3, jobs: n === 1 ? [job('a')] : [] });
    await expect(listJobs(short)).rejects.toThrow('counts 3 jobs and listed 1');
  });

  it('throws on an answer that is not a list of jobs', () => {
    for (const body of [null, {}, { message: 'Not Found' }, { total_count: 1 }, []]) {
      expect(() => readPage(body)).toThrow();
    }
    for (const bad of [null, {}, { ...job('a'), status: undefined }, { ...job('a'), name: 1 }]) {
      expect(() => readPage({ total_count: 1, jobs: [bad] })).toThrow();
    }
  });
});

/** Answers in turn, the last one for ever, on a clock only `sleep` moves. */
function script(answers: (JobAnswer[] | Error)[]) {
  let at = 0;
  let clock = 0;
  const lines: string[] = [];
  return {
    lines,
    asked: () => at,
    waited: () => clock,
    deps: {
      fetchPage: async () => {
        const answer = answers[Math.min(at++, answers.length - 1)] ?? [];
        if (answer instanceof Error) throw answer;
        return { total_count: answer.length, jobs: answer };
      },
      sleep: async (ms: number) => {
        clock += ms;
      },
      now: () => clock,
      log: (line: string) => {
        lines.push(line);
      },
    },
  };
}

const running = job('a', { status: 'in_progress', conclusion: null });
const queued = job('a', { status: 'queued', conclusion: null });

describe('waitForJobs', () => {
  it('waits through queued and running, then passes', async () => {
    const s = script([[queued], [running], [job('a')]]);
    expect(await waitForJobs(['a'], s.deps)).toBe(true);
    expect(s.asked()).toBe(3);
  });

  it('asks less often while a job has no runner', async () => {
    const q = script([[queued], [job('a')]]);
    const r = script([[running], [job('a')]]);
    await waitForJobs(['a'], q.deps);
    await waitForJobs(['a'], r.deps);
    expect(q.waited()).toBeGreaterThan(r.waited());
  });

  it('fails at the first failure and does not ask again', async () => {
    const s = script([
      [running, job('b', { conclusion: 'failure' })],
      [job('a'), job('b')],
    ]);
    expect(await waitForJobs(['a', 'b'], s.deps)).toBe(false);
    expect(s.asked()).toBe(1);
    expect(s.lines).toContain('::error::b: failure');
  });

  it('gives a job a moment to be listed, then passes', async () => {
    const s = script([[job('a')], [job('a'), job('b')]]);
    expect(await waitForJobs(['a', 'b'], s.deps)).toBe(true);
  });

  it('fails when a job stays missing, though every listed job passed', async () => {
    const s = script([[job('a')]]);
    expect(await waitForJobs(['a', 'b'], s.deps)).toBe(false);
    expect(s.lines).toContain('::error::b: missing from this run');
  });

  it('rides out an answer it cannot read', async () => {
    const s = script([new Error('GitHub answered 502'), [job('a')]]);
    expect(await waitForJobs(['a'], s.deps)).toBe(true);
  });

  it('fails when GitHub stops answering', async () => {
    const s = script([[running], new Error('GitHub answered 403')]);
    expect(await waitForJobs(['a'], s.deps)).toBe(false);
  });

  it('fails when a job never finishes', async () => {
    expect(await waitForJobs(['a'], script([[running]]).deps)).toBe(false);
  });
});

describe('githubFetcher', () => {
  const env = {
    GITHUB_REPOSITORY: 'alice/harborlight',
    GITHUB_RUN_ID: '7',
    GITHUB_RUN_ATTEMPT: '2',
    GH_TOKEN: 'placeholder',
  };

  it('asks for this attempt of this run', async () => {
    const asked: string[] = [];
    const read = githubFetcher(env, async (url) => {
      asked.push(url);
      return Response.json({ total_count: 0, jobs: [] });
    });
    await read(1);
    expect(asked).toEqual([
      'https://api.github.com/repos/alice/harborlight/actions/runs/7/attempts/2/jobs?per_page=100&page=1',
    ]);
  });

  it('throws on a refusal, so a refusal is never read as an answer', async () => {
    const read = githubFetcher(env, async () =>
      Response.json({ total_count: 0, jobs: [] }, { status: 403 }),
    );
    await expect(read(1)).rejects.toThrow('GitHub answered 403');
  });

  it('refuses to start without each variable', () => {
    for (const name of Object.keys(env)) {
      expect(() => githubFetcher({ ...env, [name]: '' })).toThrow(`${name} is not set`);
    }
  });
});
