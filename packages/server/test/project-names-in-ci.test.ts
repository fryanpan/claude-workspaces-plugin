/**
 * No real project's name is public: not in a committed list, and not on a
 * page GitHub Actions shows anyone. This repo is public, so the machine list
 * is a secret (`infra/project-machine/machine-list.ts`), jobs are numbered,
 * and a step hides every name before another step could print one
 * (`mask-names.ts`).
 *
 * The committed half compares against the invented names rather than naming
 * what it keeps out.
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { EXAMPLE_FILE } from '../../../infra/project-machine/machine-list.ts';
import { namesToHide, spellings } from '../../../infra/project-machine/mask-names.ts';

const REPO = join(import.meta.dir, '..', '..', '..');
/** `HOUSE_FIXTURE_NAMES` (scripts/scrub_names.py), and the two seats that are roles. */
const INVENTED = ['harborlight', 'riverbend', 'saltmarsh'];
const ROLES = ['team-lead', 'workspaces'];

type Entry = Record<string, unknown>;
const committed = (path: string) =>
  JSON.parse(readFileSync(path, 'utf8')) as Record<string, Entry[]>;

describe('a committed list names no real project', () => {
  it('the example machine list holds invented names alone', () => {
    const { machines = [], retired = [] } = committed(EXAMPLE_FILE);
    const projects = [...machines, ...retired].map((m) => m.project);
    expect(projects.filter((p) => !INVENTED.includes(String(p)))).toEqual([]);
    expect(projects.length).toBeGreaterThan(0);
  });

  it('the committed seats are roles, with no project', () => {
    const { seats = [] } = committed(join(REPO, 'infra/org-relay/seats.json'));
    expect(seats.map((s) => s.id)).toEqual(ROLES);
    expect(seats.filter((s) => s.project !== undefined)).toEqual([]);
  });

  it('no other list sits beside them: the Mac’s is outside every checkout', () => {
    const lists = (dir: string) =>
      readdirSync(join(REPO, dir)).filter((f) => /^(machines|seats)\b.*\.json$/.test(f));
    expect(lists('infra/project-machine')).toEqual(['machines.example.json']);
    expect(lists('infra/org-relay')).toEqual(['seats.json']);
  });
});

describe('the names a job hides', () => {
  const LIST = JSON.stringify({
    machines: [
      {
        number: 1,
        project: 'salt-marsh',
        pushRepos: ['alice/salt-notes'],
        leadToken: 'first-account',
        leadBoard: 'w-salt',
        seedBoard: 'Marsh sign-in check',
      },
    ],
    retired: [{ number: 2, project: 'riverbend' }],
    nextNumber: 3,
  });

  it('are every project, retired ones too, in each spelling a log gives it, and what the entry names', () => {
    const hidden = namesToHide({ CW_PROJECT_MACHINES: LIST });
    expect(hidden).toEqual(
      expect.arrayContaining([
        ...['salt-marsh', 'SALT_MARSH', 'SALT-MARSH', 'salt_marsh', 'Salt-marsh'],
        ...['riverbend', 'RIVERBEND', 'Riverbend'],
        ...['alice/salt-notes', 'first-account', 'w-salt', 'Marsh sign-in check'],
      ]),
    );
    // A list that will be refused still has its names hidden from the refusal.
    expect(namesToHide({ CW_PROJECT_MACHINES: '{"machines":[{"project":"riverbend"}]}' })).toEqual(
      expect.arrayContaining(['riverbend']),
    );
  });

  it('come from the Cloudflare configs and a rotate request as well', () => {
    expect(
      namesToHide({
        CF_ROUTER_CONFIG: '{"zone":"z.test","projects":{"riverbend":"o.z.test"}}',
        CF_ACCESS_CONFIG: '{"projects":{"saltmarsh":{"serviceTokens":["agent Salt"]}}}',
      }),
    ).toEqual(
      expect.arrayContaining([...spellings('riverbend'), 'saltmarsh', 'agent Salt', 'agent-salt']),
    );
    expect(namesToHide({ CF_ROTATE_REQUEST: '0123456789abcdef agent riverbend' })).toEqual([
      'agent riverbend',
      'cw-agent-riverbend-access-secret',
      'cw-agent-riverbend-access-client-id',
    ]);
  });

  it('stop the job when a list is empty, missing or not JSON, without quoting it', () => {
    expect(() => namesToHide({})).toThrow('CW_PROJECT_MACHINES');
    expect(() => namesToHide({ CW_PROJECT_MACHINES: '' })).toThrow('is empty');
    expect(() => namesToHide({ CF_ROUTER_CONFIG: ' ' })).toThrow('is empty');
    let said = '';
    try {
      namesToHide({ CW_PROJECT_MACHINES: 'riverbend, saltmarsh' });
    } catch (e) {
      said = (e as Error).message;
    }
    expect(said).toBe('CW_PROJECT_MACHINES is not JSON');
    // Beside a router config the others add names; the router's are still hidden.
    const router = { CF_ROUTER_CONFIG: '{"projects":{"harborlight":"o"}}' };
    expect(namesToHide({ ...router, CF_ACCESS_CONFIG: '', CW_PROJECT_MACHINES: '' })).toContain(
      'harborlight',
    );
    expect(namesToHide({ ...router, CW_PROJECT_MACHINES: LIST })).toContain('riverbend');
  });

  it('never hide a number, which would make GitHub drop the matrix', () => {
    const hidden = namesToHide({
      CW_PROJECT_MACHINES: '{"machines":[{"project":"riverbend","leadToken":"12"}]}',
    });
    expect(hidden).not.toContain('12');
  });

  it('are printed as the runner’s mask lines in a job, and not at all outside one', () => {
    const run = (over: Record<string, string>) => {
      const r = Bun.spawnSync([process.execPath, 'infra/project-machine/mask-names.ts'], {
        cwd: REPO,
        env: { PATH: process.env.PATH, ...over },
      });
      return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
    };
    const inJob = run({ GITHUB_ACTIONS: 'true', CW_PROJECT_MACHINES: LIST });
    expect(inJob.code).toBe(0);
    expect(inJob.out).toContain('::add-mask::salt-marsh\n');
    const unmasked = inJob.out.split('\n').filter((l) => !l.startsWith('::add-mask::'));
    expect(unmasked.join('\n')).not.toMatch(/salt|riverbend/i);
    expect(run({ CW_PROJECT_MACHINES: LIST }).out).not.toMatch(/salt|riverbend/i);
    expect(run({ GITHUB_ACTIONS: 'true' }).code).toBe(1);
  });
});

interface Step {
  name?: string;
  run?: string;
  env?: Record<string, string>;
}
interface Job {
  name?: string;
  env?: Record<string, string>;
  outputs?: Record<string, string>;
  steps?: Step[];
}

describe('every workflow job that is given a list of names', () => {
  const DIR = join(REPO, '.github/workflows');
  const jobs = readdirSync(DIR)
    .filter((f) => f.endsWith('.yml'))
    .flatMap((f) => {
      const w = Bun.YAML.parse(readFileSync(join(DIR, f), 'utf8')) as { jobs: Record<string, Job> };
      return Object.entries(w.jobs).map(([id, job]) => ({ at: `${f} ${id}`, job }));
    });
  const NAMES =
    /secrets\.(CW_PROJECT_MACHINES|CF_ROUTER_CONFIG|CF_ACCESS_CONFIG|CF_ROTATE_REQUEST)\b/g;
  /** The secrets a step is given that hold names; `!= ''` asks only whether one is set. */
  const given = (env: Record<string, string> | undefined) =>
    Object.values(env ?? {})
      .filter((v) => !v.includes("!= ''"))
      .flatMap((v) => [...v.matchAll(NAMES)].map((m) => m[1] as string));
  const isMask = (s: Step) => s.run?.includes('mask-names.ts') ?? false;

  it('hides the names of each list it is given before the step that uses it', () => {
    const holding = jobs.filter(({ job }) =>
      (job.steps ?? []).some((s) => given(s.env).length > 0),
    );
    expect(holding.map((h) => h.at).sort()).toEqual([
      'cf-rotate-token.yml rotate',
      'cloudflare.yml apply',
      'cloudflare.yml plan',
      'fly-ci-tokens.yml apply',
      'fly-provision.yml outputs',
      'fly-provision.yml provision',
      'fly.yml deploy',
      'fly.yml projects',
      'wall-read.yml cloudflare',
      'wall-read.yml fly',
    ]);
    for (const { at, job } of holding) {
      const steps = job.steps ?? [];
      const mask = steps.findIndex(isMask);
      const masked = given(steps[mask]?.env);
      expect({ at, masks: mask >= 0 }).toEqual({ at, masks: true });
      const early = steps.slice(0, mask).filter((s) => given(s.env).length > 0);
      expect({ at, early }).toEqual({ at, early: [] });
      const used = [...new Set([...given(job.env), ...steps.flatMap((s) => given(s.env))])];
      expect({ at, unmasked: used.filter((u) => !masked.includes(u)) }).toEqual({
        at,
        unmasked: [],
      });
    }
  });

  it('is called by a number: no job name, environment, group or input carries a project', () => {
    for (const f of ['fly.yml', 'fly-provision.yml', 'cf-rotate-token.yml']) {
      const w = Bun.YAML.parse(readFileSync(join(DIR, f), 'utf8')) as {
        on: { workflow_dispatch?: { inputs?: Record<string, unknown> } };
      };
      const inputs = Object.keys(w.on.workflow_dispatch?.inputs ?? {});
      expect({ f, named: inputs.filter((i) => i === 'project' || i === 'name') }).toEqual({
        f,
        named: [],
      });
      expect(JSON.stringify(w)).not.toMatch(/matrix\.project|inputs\.(project|name)\b/);
    }
  });
});
