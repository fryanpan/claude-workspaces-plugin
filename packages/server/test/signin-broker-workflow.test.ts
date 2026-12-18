/**
 * `.github/workflows/signin-broker.yml`: a merge made before the service's
 * secrets exist deploys nothing, says so, and passes; and no step but the
 * deploy is given a secret. The first step's script runs for real, in bash.
 */
import { describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

interface Step {
  id?: string;
  name?: string;
  if?: string;
  run?: string;
  env?: Record<string, string>;
}
const root = join(import.meta.dir, '..', '..', '..');
const workflow = Bun.YAML.parse(
  readFileSync(join(root, '.github/workflows/signin-broker.yml'), 'utf8'),
) as { jobs: { deploy: { if: string; environment: string; steps: Step[] } } };
const { steps, ...job } = workflow.jobs.deploy;
const gate = steps[0] as Step;

/** The first step's script, with each `X_SET` as GitHub would write it. */
function runGate(set: boolean[]) {
  const dir = mkdtempSync(join(tmpdir(), 'signin-broker-gate-'));
  const output = join(dir, 'output');
  const summary = join(dir, 'summary');
  const names = Object.keys(gate.env ?? {});
  const r = spawnSync('bash', ['-e', '-c', gate.run ?? ''], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '',
      GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: summary,
      ...Object.fromEntries(names.map((n, i) => [n, String(set[i])])),
    },
  });
  const read = (p: string) => {
    try {
      return readFileSync(p, 'utf8').trim();
    } catch {
      return '';
    }
  };
  const found = {
    status: r.status,
    log: r.stdout,
    output: read(output),
    summary: read(summary),
  };
  rmSync(dir, { recursive: true, force: true });
  return found;
}

describe('signin-broker.yml', () => {
  it('passes without deploying while any secret is missing, and names the missing ones', () => {
    const r = runGate([true, false, false]);
    expect([r.status, r.output]).toEqual([0, 'present=false']);
    for (const said of [r.log, r.summary]) {
      expect(said).toContain('NOT deployed');
      expect(said).toContain('SIGNIN_BROKER_GOOGLE_CLIENT_SECRET SIGNIN_BROKER_MASTER_KEY');
      expect(said).not.toContain('SIGNIN_BROKER_GOOGLE_CLIENT_ID');
    }
    // CONTROL: with all three it goes on, and says nothing.
    expect(runGate([true, true, true])).toEqual({
      status: 0,
      output: 'present=true',
      log: '',
      summary: '',
    });
  });

  it('runs every other step only when that step found them all, on main', () => {
    expect(gate.id).toBe('secrets');
    for (const s of steps.slice(1)) expect(s.if).toBe("steps.secrets.outputs.present == 'true'");
    expect(job).toMatchObject({
      if: "github.ref == 'refs/heads/main'",
      environment: 'cloudflare-prod',
    });
  });

  it('gives a secret to the deploy step alone', () => {
    const holds = (s: Step) =>
      Object.values(s.env ?? {}).some((v) => /secrets\./.test(v) && !/ != '' }}$/.test(v));
    expect(steps.filter(holds).map((s) => s.name)).toEqual(['Deploy and smoke-test']);
    expect(steps.map((s) => s.run ?? '').filter((run) => run.includes('secrets.'))).toEqual([]);
  });
});
