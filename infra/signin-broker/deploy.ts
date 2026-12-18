#!/usr/bin/env bun
/**
 * Puts the shared sign-in service live, from CI
 * (`.github/workflows/signin-broker.yml`; README.md beside this file):
 *
 *   1. Terraform (`infra/cloudflare/apps/signin-broker`): the D1 database, a
 *      placeholder Worker and its custom domain.
 *   2. The Worker's three secrets, through the Cloudflare API.
 *   3. wrangler: the D1 migrations, then the Worker.
 *   4. The smoke test (`smoke.ts`) against the live service.
 *
 * Run as `bun infra/cloudflare/ci-credentials.ts --account-id -- bun
 * infra/signin-broker/deploy.ts`, which adds the state bucket's key and the
 * account id. Every value goes into a child's environment or an API request
 * body, never an argument, a file, Terraform or a printed line. What prints
 * is the plan's addresses and verbs, step names and secret names.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SIGNIN_BROKER_ORIGIN } from '../../packages/server/src/auth/signin-broker-client.ts';
import { DEFAULT_STATE_BUCKET, backendConfig } from '../cloudflare/credentials.ts';
import { planSummary } from '../cloudflare/plan-summary.ts';
import { APP_DIRS, type TfResult, spawnTerraform } from '../cloudflare/terraform.ts';
import { type CloudflareApi, cloudflareApi } from '../project-machine/cloudflare.ts';
import { SENT, badValue } from './keys.ts';
import { smoke } from './smoke.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..', '..');

export const APP = {
  name: 'signin-broker',
  zone: 'fryanpan.com',
  hostname: new URL(SIGNIN_BROKER_ORIGIN).hostname,
  compatibilityDate: '2026-11-01',
} as const;

const CREDENTIALS = [
  'CLOUDFLARE_API_TOKEN',
  'CLOUDFLARE_ACCOUNT_ID',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
] as const;

export interface DeployIo {
  env: Record<string, string | undefined>;
  cf: CloudflareApi;
  /** terraform in the service's root, `env` added; stdout captured. */
  terraform: (args: string[], env: Record<string, string>) => TfResult;
  /** wrangler with `env` added; its exit code. Output goes to the log. */
  wrangler: (args: string[], env: Record<string, string>) => number;
  /** Writes a file only this run can read; returns its path. */
  writePrivate: (name: string, content: string) => string;
  smoke: (cfg: {
    origin: string;
    googleClientId: string;
  }) => Promise<{ ok: boolean; lines: string[] }>;
  out: (s: string) => void;
}

/** The wrangler config this run deploys with; the D1 id comes from Terraform. */
export function wranglerConfig(d1DatabaseId: string) {
  return {
    name: APP.name,
    main: join(HERE, 'src', 'worker.ts'),
    compatibility_date: APP.compatibilityDate,
    compatibility_flags: ['nodejs_compat'],
    // Terraform owns the custom domain; wrangler deploys code alone.
    workers_dev: false,
    preview_urls: false,
    d1_databases: [
      {
        binding: 'DB',
        database_name: APP.name,
        database_id: d1DatabaseId,
        migrations_dir: join(HERE, 'migrations'),
      },
    ],
    // Per network and per Cloudflare location, so a brake and not a quota. A
    // sign-in is two starts (there and back) and two redemptions.
    ratelimits: [
      { name: 'START_LIMIT', namespace_id: '7101', simple: { limit: 30, period: 60 } },
      { name: 'TOKEN_LIMIT', namespace_id: '7102', simple: { limit: 60, period: 60 } },
    ],
    // Deletes rows nobody used.
    triggers: { crons: ['*/10 * * * *'] },
    // An invocation log records the request's URL, and /callback/google's
    // holds Google's code. The service's own lines (`BrokerEvent`) are kept.
    observability: { enabled: true, logs: { enabled: true, invocation_logs: false } },
  };
}

class Stop extends Error {}

export async function deploy(io: DeployIo): Promise<number> {
  const say = (s: string) => io.out(`[signin-broker] ${s}\n`);
  const v = (n: string) => io.env[n]?.trim() ?? '';
  const missing = [...CREDENTIALS, ...SENT.map((s) => s.github)].filter((n) => !v(n));
  if (missing.length) {
    say(`${missing.join(', ')} not set; nothing was changed`);
    return 1;
  }
  const bad = SENT.flatMap((s) => badValue(s, v(s.github)) ?? []);
  if (bad.length) {
    say(`${bad.join('; ')}; nothing was changed`);
    return 1;
  }
  const account = v('CLOUDFLARE_ACCOUNT_ID');
  const tf = (args: string[], env: Record<string, string>, what: string): TfResult => {
    const r = io.terraform(args, env);
    if (r.status !== 0) throw new Stop(`terraform ${what} exited ${r.status}`);
    return r;
  };
  try {
    // 1. Terraform. It is given no secret but its own credentials.
    const backend = io.writePrivate(
      'backend.hcl',
      backendConfig(APP.name, account, v('CF_TFSTATE_BUCKET') || DEFAULT_STATE_BUCKET),
    );
    const plan = join(dirname(backend), 'signin-broker.tfplan');
    const tfEnv: Record<string, string> = {
      CLOUDFLARE_API_TOKEN: v('CLOUDFLARE_API_TOKEN'),
      AWS_ACCESS_KEY_ID: v('AWS_ACCESS_KEY_ID'),
      AWS_SECRET_ACCESS_KEY: v('AWS_SECRET_ACCESS_KEY'),
      TF_INPUT: '0',
      TF_DATA_DIR: join(dirname(backend), 'tf-data'),
      TF_VAR_account_id: account,
      TF_VAR_app_name: APP.name,
      TF_VAR_zone_name: APP.zone,
      TF_VAR_hostname: APP.hostname,
    };
    const init = ['init', '-input=false', '-lockfile=readonly', '-reconfigure'];
    tf([...init, `-backend-config=${backend}`], tfEnv, 'init');
    tf(['plan', '-input=false', `-out=${plan}`], tfEnv, 'plan');
    io.out(planSummary(tf(['show', '-json', plan], tfEnv, 'show').stdout, APP.name));
    tf(['apply', '-input=false', plan], tfEnv, 'apply');
    const outputs = JSON.parse(tf(['output', '-json'], tfEnv, 'output').stdout) as Record<
      string,
      { value?: unknown }
    >;
    const output = (name: string): string => {
      const value = outputs[name]?.value;
      if (typeof value !== 'string' || value === '') {
        throw new Stop(`terraform output ${name} is empty`);
      }
      return value;
    };
    const script = output('script_name');

    // 2. Secrets.
    for (const s of SENT) {
      await io.cf('PUT', `/accounts/${account}/workers/scripts/${script}/secrets`, {
        name: s.worker,
        text: v(s.github),
        type: 'secret_text',
      });
    }
    say(`Worker secrets set: ${SENT.map((s) => s.worker).join(', ')}`);

    // 3. The tables, then the code that reads them.
    const wEnv = {
      CLOUDFLARE_API_TOKEN: v('CLOUDFLARE_API_TOKEN'),
      CLOUDFLARE_ACCOUNT_ID: account,
      WRANGLER_SEND_METRICS: 'false',
      CI: 'true',
    };
    const config = io.writePrivate(
      'wrangler.json',
      `${JSON.stringify(wranglerConfig(output('d1_database_id')), null, 2)}\n`,
    );
    const migrate = ['d1', 'migrations', 'apply', 'DB', '--remote', '--config', config];
    if (io.wrangler(migrate, wEnv) !== 0) throw new Stop('wrangler d1 migrations apply failed');
    if (io.wrangler(['deploy', '--config', config], wEnv) !== 0) {
      throw new Stop('wrangler deploy failed');
    }

    // 4. Smoke.
    const result = await io.smoke({
      origin: SIGNIN_BROKER_ORIGIN,
      googleClientId: v('SIGNIN_BROKER_GOOGLE_CLIENT_ID'),
    });
    for (const l of result.lines) io.out(`  ${l}\n`);
    if (!result.ok) throw new Stop('the smoke test failed');
    say(`live at ${SIGNIN_BROKER_ORIGIN}`);
    return 0;
  } catch (e) {
    // A Stop says what failed; anything else may have been raised beside a value.
    const known =
      e instanceof Stop || (e instanceof Error && /^(GET|PUT|POST|DELETE) /.test(e.message));
    say(known ? (e as Error).message : 'failed with an unexpected error');
    return 1;
  }
}

if (import.meta.main) {
  const dir = mkdtempSync(join(tmpdir(), 'signin-broker-'));
  const wranglerBin = join(REPO, 'templates', 'signin', 'node_modules', '.bin', 'wrangler');
  // Read once, then dropped: terraform and wrangler inherit this environment,
  // and neither needs the service's secrets.
  const env = { ...process.env };
  for (const s of SENT) Reflect.deleteProperty(process.env, s.github);
  deploy({
    env,
    cf: cloudflareApi(env.CLOUDFLARE_API_TOKEN?.trim() ?? ''),
    terraform: (args, e) => spawnTerraform(APP_DIRS['signin-broker'], args, e, true, dir),
    wrangler: (args, e) =>
      spawnSync(wranglerBin, args, { stdio: 'inherit', env: { ...process.env, ...e } }).status ?? 1,
    writePrivate: (name, content) => {
      const p = join(dir, name);
      writeFileSync(p, content, { mode: 0o600 });
      return p;
    },
    smoke: (cfg) =>
      smoke(
        { fetch: (r) => fetch(r), sleep: (ms) => new Promise((done) => setTimeout(done, ms)) },
        cfg,
      ),
    out: (s) => process.stdout.write(s),
  }).then((code) => {
    rmSync(dir, { recursive: true, force: true });
    process.exit(code);
  });
}
