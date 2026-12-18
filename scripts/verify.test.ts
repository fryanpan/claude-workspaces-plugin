import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CI_ONLY,
  CI_WORKFLOW,
  FAST_EXTRA,
  MEMBERS,
  type Member,
  NON_GATE_JOBS,
  ciGateTokens,
  ciJobIds,
  ciRunTokens,
  fastMembers,
  overallExit,
  parityProblems,
  requiredCheckProblems,
  runMembers,
} from './verify.ts';

const member = (id: string): Member => ({ id, title: id, argv: [id], ci: id });

/** A stub clock: each read advances a fixed step, so no assertion below is a
 *  wall-clock assertion — the durations are chosen by the test, not measured. */
function stubClock(stepMs: number): () => number {
  let t = 0;
  return () => {
    t += stepMs;
    return t;
  };
}

describe('runMembers', () => {
  it('reports a failure that CI would report, and keeps going past it', () => {
    const ran: string[] = [];
    const results = runMembers(
      [member('lint'), member('loc:audit'), member('typecheck')],
      (m) => {
        ran.push(m.id);
        return m.id === 'loc:audit' ? 1 : 0;
      },
      { now: stubClock(1000) },
    );

    expect(ran).toEqual(['lint', 'loc:audit', 'typecheck']);
    expect(results.map((r) => [r.member.id, r.exitCode])).toEqual([
      ['lint', 0],
      ['loc:audit', 1],
      ['typecheck', 0],
    ]);
    expect(overallExit(results)).not.toBe(0);
  });

  it('exits zero only when every member did', () => {
    const all = [member('lint'), member('typecheck')];
    expect(overallExit(runMembers(all, () => 0, { now: stubClock(1) }))).toBe(0);
  });

  it('counts a member killed by a signal as a failure, not as a zero', () => {
    // Bun.spawnSync reports exitCode null when a child dies on a signal. A
    // wrapper that passed that through unchanged would report a green run over
    // a suite the OOM killer stopped — the exact "believed pass" this command
    // exists to make impossible.
    const results = runMembers([member('test:server')], () => null, { now: stubClock(1) });
    expect(results[0]?.exitCode).not.toBe(0);
    expect(overallExit(results)).not.toBe(0);
  });

  it('stops at the first failure under --bail, and still reports non-zero', () => {
    const ran: string[] = [];
    const results = runMembers(
      [member('lint'), member('loc:audit'), member('typecheck')],
      (m) => {
        ran.push(m.id);
        return m.id === 'loc:audit' ? 3 : 0;
      },
      { bail: true, now: stubClock(1) },
    );

    expect(ran).toEqual(['lint', 'loc:audit']);
    expect(results).toHaveLength(2);
    expect(overallExit(results)).not.toBe(0);
  });

  it('times each member from the injected clock', () => {
    const results = runMembers([member('lint'), member('typecheck')], () => 0, {
      now: stubClock(500),
    });
    expect(results.map((r) => r.ms)).toEqual([500, 500]);
  });
});

describe('ciRunTokens', () => {
  const workflow = [
    'jobs:',
    '  verify:',
    '    steps:',
    '      - run: bun install --frozen-lockfile',
    '      # Prose about the gates often names one: bun run check:mentioned-in-prose',
    '      - name: A step whose NAME says bun run check:named-not-run',
    '        run: bun run typecheck',
    '      - name: A block scalar',
    '        run: |',
    '          bun run scripts/collector.ts --exclude 1 > out.json',
    '',
    '          # bun run check:commented-inside-a-block',
    '          bun run check:plugin-version --base origin/main',
    '      - run: echo done',
    '  other-job:',
    '    steps:',
    '      - run: bun run notes:eval',
  ].join('\n');

  it('takes commands only from run: values, never from comments or step names', () => {
    expect(ciRunTokens(workflow, 'verify')).toEqual([
      'typecheck',
      'scripts/collector.ts',
      'check:plugin-version',
    ]);
  });

  it('does not reach into the next job', () => {
    expect(ciRunTokens(workflow, 'verify')).not.toContain('notes:eval');
    expect(ciRunTokens(workflow, 'other-job')).toEqual(['notes:eval']);
  });

  it('says so when the job is not there, rather than reporting an empty set', () => {
    // An empty list is the answer that would make parity vacuously pass.
    expect(() => ciRunTokens(workflow, 'renamed-job')).toThrow(/renamed-job/);
  });
});

describe('ciJobIds and ciGateTokens', () => {
  const workflow = [
    'name: CI',
    'on:',
    '  pull_request:',
    'jobs:',
    '  gates:',
    '    steps:',
    '      - run: bun run lint',
    '  client:',
    '    strategy:',
    '      matrix:',
    '        shard: [1, 2]',
    '    steps:',
    '      - run: bun run test:vitest --shard=1/2',
    '  paid-slice:',
    '    steps:',
    '      - run: bun run notes:eval --smoke',
  ].join('\n');

  it('enumerates the jobs rather than being told one name', () => {
    // A parity check pinned to a single job goes vacuous the moment CI is
    // split — which is exactly what this change did to it.
    expect(ciJobIds(workflow)).toEqual(['gates', 'client', 'paid-slice']);
  });

  it('does not mistake a nested key for a job', () => {
    expect(ciJobIds(workflow)).not.toContain('matrix');
    expect(ciJobIds(workflow)).not.toContain('steps');
  });

  it('reads every gating job, and skips the ones with a written reason', () => {
    const { tokens, problems } = ciGateTokens(workflow, { 'paid-slice': 'costs money' });
    expect(tokens).toEqual(['lint', 'test:vitest']);
    expect(problems).toEqual([]);
  });

  it('reports an exclusion for a job that is not there any more', () => {
    // A stale excuse protects nothing, and reads like it protects something.
    const { problems } = ciGateTokens(workflow, { 'renamed-job': 'because' });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('renamed-job');
  });

  it('throws rather than returning an empty set when there are no jobs', () => {
    expect(() => ciJobIds('name: CI\non:\n  push:\n')).toThrow(/jobs/);
  });

  it('excuses only jobs the real workflow actually has', () => {
    const ids = ciJobIds(readFileSync(CI_WORKFLOW, 'utf8'));
    for (const job of Object.keys(NON_GATE_JOBS)) expect(ids).toContain(job);
  });
});

describe('requiredCheckProblems', () => {
  const wf = (opts: { b?: string[]; ci?: string[] } = {}) =>
    [
      'jobs:',
      '  a:',
      '    runs-on: x',
      '  b:',
      ...(opts.b ?? ['    strategy:', '      matrix:', '        shard: [1, 2]']),
      '  ci:',
      '    steps:',
      ...(opts.ci ?? ['      - run: bun run scripts/ci-wait.ts']),
      '',
    ].join('\n');
  const table = { a: null, b: 2 };
  /** The problems, which must be exactly one. */
  const only = (yaml: string, expected: Record<string, number | null> = table): string => {
    const problems = requiredCheckProblems(yaml, expected);
    expect(problems).toHaveLength(1);
    return problems[0] ?? '';
  };

  it('is quiet when the table names every job and shard', () => {
    expect(requiredCheckProblems(wf(), table)).toEqual([]);
  });

  it('holds for the real workflow and the real table', () => {
    expect(requiredCheckProblems(readFileSync(CI_WORKFLOW, 'utf8'))).toEqual([]);
  });

  it('names a job the required check does not wait for', () => {
    expect(only(wf(), { a: null })).toContain('`b`');
  });

  it('names a job the table expects and the workflow lost', () => {
    expect(only(wf(), { ...table, gone: 3 })).toContain('`gone`');
  });

  it('names a job whose shards were added or removed on one side', () => {
    expect(only(wf(), { a: null, b: 3 })).toContain('`b` 2 shard(s)');
    expect(only(wf(), { a: 1, b: 2 })).toContain('`a` no shard(s)');
    expect(only(wf(), { a: null, b: null })).toContain('`b` 2 shard(s)');
  });

  it('refuses a matrix or a name it cannot turn into job names', () => {
    const matrix = ['    strategy:', '      matrix:', '        os: [x, y]'];
    expect(only(wf({ b: matrix }))).toContain('matrix');
    const gap = ['    strategy:', '      matrix:', '        shard: [1, 3]'];
    expect(only(wf({ b: gap }))).toContain('matrix');
    const named = ['    name: B', '    strategy:', '      matrix:', '        shard: [1, 2]'];
    expect(only(wf({ b: named }))).toContain('`name:`');
  });

  it('says so when the required job does not wait at all', () => {
    expect(only(wf({ ci: ['      - run: bun run coverage'] }))).toContain('scripts/ci-wait.ts');
  });

  it('refuses a wait whose verdict is thrown away', () => {
    for (const run of ['scripts/ci-wait.ts || true', 'scripts/ci-wait.ts --shards client']) {
      expect(only(wf({ ci: [`      - run: bun run ${run}`] })), run).toContain('does not run');
    }
  });

  it('refuses a required job or wait step that can be skipped or ignored', () => {
    const step = '      - run: bun run scripts/ci-wait.ts';
    for (const key of ['needs: [a]', "if: github.event_name == 'push'", 'continue-on-error: true'])
      expect(only(wf({ ci: [step, `    ${key}`] })), key).toContain(key);
    for (const key of ['if: false', 'continue-on-error: true']) {
      expect(only(wf({ ci: [step, `        ${key}`] })), key).toContain(key);
      const first = [`      - ${key}`, '        run: bun run scripts/ci-wait.ts'];
      expect(only(wf({ ci: first })), key).toContain(key);
    }
    // Another step may have a condition of its own.
    const other = ['      - run: x', '        if: false', step, '      - if: false'];
    expect(requiredCheckProblems(wf({ ci: other }), table)).toEqual([]);
  });

  it('says so when the required job is missing', () => {
    expect(only('jobs:\n  a:\n    runs-on: x\n')).toContain('no `ci` job');
  });
});

describe('parityProblems', () => {
  const members = [member('lint'), member('typecheck')];

  it('is quiet when the two sides agree', () => {
    expect(parityProblems(members, ['lint', 'typecheck'])).toEqual([]);
  });

  it('names a gate CI gained that no member covers', () => {
    const problems = parityProblems(members, ['lint', 'typecheck', 'check:invented']);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('check:invented');
  });

  it('names a gate a member claims that CI no longer runs', () => {
    const problems = parityProblems(members, ['lint']);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('typecheck');
  });

  it('accepts a CI-only gate that carries a written reason', () => {
    const ciOnly = Object.keys(CI_ONLY);
    expect(ciOnly.length).toBeGreaterThan(0);
    expect(parityProblems(members, ['lint', 'typecheck', ...ciOnly])).toEqual([]);
  });
});

describe('MEMBERS', () => {
  it('has no duplicate ids, so --only cannot be ambiguous', () => {
    const ids = MEMBERS.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('gives every member a runnable command except parity, which runs in-process', () => {
    for (const m of MEMBERS) {
      if (m.id === 'parity') expect(m.argv).toEqual([]);
      else expect(m.argv.length).toBeGreaterThan(0);
    }
  });
});

describe('--fast', () => {
  const ids = fastMembers().map((m) => m.id);

  it('holds every static gate a push used to be told to run by hand', () => {
    for (const id of [
      'typecheck',
      'lint',
      'loc:audit',
      'test:audit',
      'check:imports',
      'check:architecture',
    ]) {
      expect(ids).toContain(id);
    }
  });

  it('holds the registry checks CI kept finding rows missing from', () => {
    expect(ids).toContain('check:tree-fs');
    expect(ids).toContain('test:registries');
  });

  it('launches no browser, builds nothing and runs neither whole suite', () => {
    for (const m of fastMembers()) expect(m.browser).toBeUndefined();
    for (const slow of [
      'build:widget',
      'check:widget-size',
      'test:vitest',
      'test:server',
      'coverage',
    ]) {
      expect(ids).not.toContain(slow);
    }
  });

  it('runs a FAST_EXTRA script that exists and names test files that exist', () => {
    const root = join(CI_WORKFLOW, '..', '..', '..');
    const scripts = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts as Record<
      string,
      string
    >;
    for (const m of FAST_EXTRA) {
      const script = scripts[m.argv[0] ?? ''];
      expect(script).toBeDefined();
      const files = (script ?? '').match(/test\/[\w.-]+\.test\.ts/g) ?? [];
      expect(files.length).toBeGreaterThan(0);
      for (const f of files) expect(existsSync(join(root, 'packages', 'server', f))).toBe(true);
    }
  });

  it('keeps FAST_EXTRA out of the full run, where test:server already covers it', () => {
    for (const m of FAST_EXTRA) expect(MEMBERS.some((x) => x.id === m.id)).toBe(false);
  });
});
