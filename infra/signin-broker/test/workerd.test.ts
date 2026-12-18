/**
 * The sign-in service as it ships: bundled by wrangler from the config
 * deploy.ts writes, its migrations applied by wrangler, and run by workerd
 * with a local D1. The bun suites in `packages/server/test/signin-broker*`
 * prove the rules; this proves the Worker boots, its bindings are named
 * right, and a one-use row is one-use in the real D1 engine. Nothing leaves
 * the machine: Google is only ever a redirect nobody follows.
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  SIGNIN_BROKER_ORIGIN,
  brokerSecretFor,
} from '../../../packages/server/src/auth/signin-broker-client.ts';
import { wranglerConfig } from '../config.ts';
import { startProblem } from '../smoke.ts';
import { sha256 } from '../src/store.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const TEMPLATE = join(HERE, '..', '..', '..', 'templates', 'signin');
const MASTER = 'fixture-master-key-for-tests-only-0123456789abcdef';
const CLIENT_ID = 'fixture-client-harborlight';
const HOST = 'riverbend-workspaces.fryanpan.com';
const RETURN = `https://${HOST}/api/auth/callback/google`;
const CODE = 'fixture-code';
const VERIFIER = 'board-verifier-fixture-0123456789-abcdefghijklmnop';

interface DevWorker {
  fetch(path: string, init?: RequestInit): Promise<Response>;
  stop(): Promise<void>;
}
interface Wrangler {
  unstable_dev(script: string, options: Record<string, unknown>): Promise<DevWorker>;
}

process.env.WRANGLER_SEND_METRICS = 'false';
let dir: string;
let worker: DevWorker;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'signin-broker-workerd-'));
  const migrations = join(HERE, '..', 'migrations');
  for (const f of readdirSync(migrations)) copyFileSync(join(migrations, f), join(dir, f));
  // A finished sign-in, waiting for its board. It does not expire in this test.
  writeFileSync(
    join(dir, '9999_seed.sql'),
    `INSERT INTO grants VALUES ('${sha256(CODE)}', '${HOST}', '${RETURN}', '${sha256(VERIFIER)}',
       '{"sub":"g-alice","email":"alice@harborlight.test","email_verified":true}', 99999999999999);`,
  );
  const config = wranglerConfig('00000000-0000-0000-0000-000000000000');
  const path = join(dir, 'wrangler.json');
  const [db] = config.d1_databases;
  writeFileSync(
    path,
    JSON.stringify({ ...config, d1_databases: [{ ...db, migrations_dir: dir }] }),
  );
  const state = join(dir, 'state');
  const applied = spawnSync(
    join(TEMPLATE, 'node_modules', '.bin', 'wrangler'),
    ['d1', 'migrations', 'apply', 'DB', '--local', '--persist-to', state, '--config', path],
    { encoding: 'utf8', env: { ...process.env, CI: 'true' } },
  );
  if (applied.status !== 0) throw new Error(`migrations: ${applied.stdout}${applied.stderr}`);
  const wrangler = createRequire(join(TEMPLATE, 'package.json'))('wrangler') as Wrangler;
  worker = await wrangler.unstable_dev(config.main, {
    config: path,
    local: true,
    persistTo: state,
    ip: '127.0.0.1',
    port: 0,
    inspect: false,
    logLevel: 'error',
    vars: { GOOGLE_CLIENT_ID: CLIENT_ID, GOOGLE_CLIENT_SECRET: 'fixture', MASTER_KEY: MASTER },
    experimental: { disableExperimentalWarning: true, testMode: true },
  });
}, 90_000);
afterAll(async () => {
  await worker?.stop();
  rmSync(dir, { recursive: true, force: true });
}, 30_000);

describe('the sign-in service in workerd', () => {
  it('is ready: its tables, its secrets and its bindings are all found', async () => {
    const res = await worker.fetch('/health');
    expect(await res.json()).toEqual({ ok: true });
  });

  it('starts a sign-in, and brings a cancelled one home to the browser that left', async () => {
    const start = new URLSearchParams({
      response_type: 'code',
      client_id: HOST,
      redirect_uri: RETURN,
      state: 'board-state-fixture',
      code_challenge: sha256(VERIFIER),
      code_challenge_method: 'S256',
    });
    const res = await worker.fetch(`/authorize?${start}`, { redirect: 'manual' });
    expect(startProblem(res, SIGNIN_BROKER_ORIGIN, CLIENT_ID)).toBeNull();
    const state = new URL(res.headers.get('location') ?? '').searchParams.get('state') ?? '';
    const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const back = (held: string) =>
      worker.fetch(`/callback/google?error=access_denied&state=${state}`, {
        redirect: 'manual',
        headers: { cookie: held },
      });
    const home = await back(cookie);
    expect(home.status).toBe(302);
    expect(home.headers.get('location')).toBe(
      `${RETURN}?error=access_denied&state=board-state-fixture`,
    );
    expect((await back(`${cookie}x`)).status).toBe(400);
  });

  it('redeems a code once, and its token reads the profile once', async () => {
    const redeem = () =>
      worker.fetch('/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: HOST,
          client_secret: brokerSecretFor(MASTER, HOST),
          redirect_uri: RETURN,
          code: CODE,
          code_verifier: VERIFIER,
        }).toString(),
      });
    const both = await Promise.all([redeem(), redeem()]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 400]);
    const ok = both.find((r) => r.status === 200);
    const { access_token } = (await ok?.json()) as { access_token: string };
    const who = () =>
      worker.fetch('/userinfo', { headers: { authorization: `Bearer ${access_token}` } });
    expect(await (await who()).json()).toMatchObject({ sub: 'g-alice' });
    expect((await who()).status).toBe(401);
  });
});
