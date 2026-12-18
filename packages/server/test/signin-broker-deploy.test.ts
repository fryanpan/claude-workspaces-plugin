/**
 * Putting the shared sign-in service live (`infra/signin-broker/deploy.ts`,
 * `smoke.ts`): the order of the steps and where each value goes. Cloudflare,
 * terraform and wrangler are fakes. What the Terraform root makes is
 * `infra/cloudflare/apps/signin-broker/tests/`.
 */
import { describe, expect, it } from 'bun:test';
import type { CloudflareApi } from '../../../infra/project-machine/cloudflare.ts';
import { APP } from '../../../infra/signin-broker/config.ts';
import { type DeployIo, deploy } from '../../../infra/signin-broker/deploy.ts';
import { smoke } from '../../../infra/signin-broker/smoke.ts';
import { createBroker } from '../../../infra/signin-broker/src/broker.ts';
import { SIGNIN_BROKER_ORIGIN } from '../src/auth/signin-broker-client.ts';
import { brokerHarness } from './signin-broker-harness.ts';

const ACCOUNT = 'a'.repeat(32);
const SECRETS = {
  SIGNIN_BROKER_GOOGLE_CLIENT_ID: '1234-fixture.apps.googleusercontent.com',
  SIGNIN_BROKER_GOOGLE_CLIENT_SECRET: 'fixture-google-secret-Riverbend',
  SIGNIN_BROKER_MASTER_KEY: 'fixture-master-key-Saltmarsh-0123456789abcdefghij',
};
const ENV = {
  CLOUDFLARE_API_TOKEN: 'fixture-cf-Riverbend',
  CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
  AWS_ACCESS_KEY_ID: 'fixture-r2-id-Harborlight',
  AWS_SECRET_ACCESS_KEY: 'fixture-r2-secret-Saltmarsh',
  ...SECRETS,
};

async function run(opts: { env?: Record<string, string>; fails?: string; smokeOk?: boolean } = {}) {
  const calls: string[] = [];
  const bodies: unknown[] = [];
  const files: Record<string, string> = {};
  const childEnvs: Record<string, string>[] = [];
  const childArgs: string[][] = [];
  let printed = '';
  const child = (tool: string, args: string[], env: Record<string, string>) => {
    const name = `${tool} ${args[0]}`;
    calls.push(name);
    childEnvs.push(env);
    childArgs.push(args);
    return opts.fails === name ? 1 : 0;
  };
  const cf = (async (method: string, path: string, body?: unknown) => {
    expect(path).toBe(`/accounts/${ACCOUNT}/workers/scripts/${APP.name}/secrets`);
    calls.push(`cf ${method} ${(body as { name: string }).name}`);
    bodies.push(body);
    return {};
  }) as CloudflareApi;
  const io: DeployIo = {
    env: { ...ENV, ...opts.env },
    cf,
    terraform: (args, env) => ({
      status: child('terraform', args, env),
      stdout:
        args[0] === 'output'
          ? JSON.stringify({
              script_name: { value: APP.name },
              d1_database_id: { value: '11111111-2222-3333-4444-555555555555' },
            })
          : '{"resource_changes":[]}',
    }),
    wrangler: (args, env) => child('wrangler', args, env),
    writePrivate: (name, content) => {
      files[name] = content;
      return `/private/${name}`;
    },
    smoke: async (cfg) => {
      calls.push('smoke');
      expect(cfg.origin).toBe(SIGNIN_BROKER_ORIGIN);
      return { ok: opts.smokeOk ?? true, lines: ['ok   the service is ready'] };
    },
    out: (s) => {
      printed += s;
    },
  };
  return { code: await deploy(io), calls, bodies, files, childEnvs, childArgs, printed };
}

describe('deploying the sign-in service', () => {
  it('makes the database and the domain, sets the secrets, then migrates, deploys and checks', async () => {
    const r = await run();
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([
      'terraform init',
      'terraform plan',
      'terraform show',
      'terraform apply',
      'terraform output',
      'cf PUT GOOGLE_CLIENT_ID',
      'cf PUT GOOGLE_CLIENT_SECRET',
      'cf PUT MASTER_KEY',
      'wrangler d1',
      'wrangler deploy',
      'smoke',
    ]);
    expect(r.bodies).toContainEqual({
      name: 'MASTER_KEY',
      text: SECRETS.SIGNIN_BROKER_MASTER_KEY,
      type: 'secret_text',
    });
  });

  it('gives the service’s secrets to Cloudflare’s secrets API and to nothing else', async () => {
    const r = await run();
    const elsewhere = JSON.stringify([r.printed, r.files, r.childEnvs, r.childArgs]);
    for (const value of Object.values(SECRETS)) expect(elsewhere).not.toContain(value);
    expect(r.printed).not.toContain(ENV.CLOUDFLARE_API_TOKEN);
  });

  it('keeps request URLs out of Cloudflare’s logs, sweeps on a timer, and has one address', async () => {
    const config = JSON.parse((await run()).files['wrangler.json'] ?? '{}');
    expect(config.observability.logs.invocation_logs).toBe(false);
    expect(config.triggers.crons).toHaveLength(1);
    expect([config.workers_dev, config.preview_urls]).toEqual([false, false]);
  });

  it('changes nothing while a value is missing or is not what its name says', async () => {
    for (const name of Object.keys(SECRETS)) {
      for (const value of ['', 'pasted wrong']) {
        const r = await run({ env: { [name]: value } });
        expect(r.code).toBe(1);
        expect(r.calls).toEqual([]);
        expect(r.printed).toContain(name);
        expect(r.printed).not.toContain('pasted wrong');
      }
    }
  });

  it('stops at the step that fails, and fails when the live check does', async () => {
    for (const fails of ['terraform plan', 'terraform apply', 'wrangler d1', 'wrangler deploy']) {
      const r = await run({ fails });
      expect(r.code).toBe(1);
      expect(r.calls.at(-1)).toBe(fails);
    }
    expect((await run({ smokeOk: false })).code).toBe(1);
  });
});

describe('the live check', () => {
  const googleClientId = SECRETS.SIGNIN_BROKER_GOOGLE_CLIENT_ID;
  /** The service itself, as the check would reach it, with a change to break it. */
  function live(change: (req: Request) => Response | null = () => null) {
    const h = brokerHarness();
    h.env.GOOGLE_CLIENT_ID = googleClientId;
    const broker = createBroker({ log: () => {} });
    let waits = 0;
    const result = smoke(
      {
        fetch: async (req) => change(req) ?? broker.fetch(req, h.env),
        sleep: async () => void waits++,
      },
      { origin: SIGNIN_BROKER_ORIGIN, googleClientId },
    );
    return result.then((r) => ({ ...r, waits }));
  }

  it('passes the service as it is, and waits for a first deploy to come up', async () => {
    expect(await live()).toMatchObject({ ok: true, waits: 0 });
    let asked = 0;
    const slow = await live((req) =>
      req.url.endsWith('/health') && ++asked < 4 ? new Response('', { status: 503 }) : null,
    );
    expect(slow).toMatchObject({ ok: true, waits: 3 });
  });

  it('fails a service that never comes up, or that redirects anywhere else', async () => {
    const down = await live(() => new Response('', { status: 503 }));
    expect(down.ok).toBe(false);
    expect(down.lines).toHaveLength(1);
    const stray = await live((req) =>
      req.url.includes('/authorize') ? Response.redirect('https://saltmarsh.test/', 302) : null,
    );
    expect(stray.ok).toBe(false);
    expect(stray.lines.filter((l) => l.startsWith('FAIL'))).toHaveLength(2);
    expect(stray.lines.join()).not.toContain(googleClientId);
  });
});
