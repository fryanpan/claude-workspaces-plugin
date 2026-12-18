/**
 * The pieces of the Terraform path that CI and `machine:deploy` lean on
 * (infra/cloudflare/credentials.ts, plan-summary.ts, outputs.ts): where each
 * credential comes from, what a public plan summary may say, and how the
 * outputs `machine:deploy` reads are checked. Fake sources and a fake
 * terraform; nothing reads the Keychain, the state bucket or Cloudflare.
 */
import { describe, expect, it } from 'bun:test';
import {
  backendConfig,
  stateCredentials,
  tfCredentials,
} from '../../../infra/cloudflare/credentials.ts';
import {
  type OutputIo,
  StateRefused,
  parseOutputs,
  readOutputs,
} from '../../../infra/cloudflare/outputs.ts';
import { planSummary, verbOf } from '../../../infra/cloudflare/plan-summary.ts';
import { parseEnvNames } from '../../../infra/cloudflare/vars.ts';

const ACCOUNT = 'b'.repeat(32);
const TOKEN = 'fixture-token-Saltmarsh-0000000000';
const R2 = { accessKeyId: 'fixture-r2-id', secretAccessKey: 'fixture-r2-secret-Saltmarsh' };

const keychain = (entries: Record<string, string>) => ({
  keychainHas: (n: string) => n in entries,
  keychainRead: (n: string) => entries[n] ?? '',
});

describe('credentials', () => {
  it('takes the token from the environment and the state key from the Keychain', () => {
    const c = tfCredentials({
      env: { CLOUDFLARE_API_TOKEN: `${TOKEN}\n` },
      ...keychain({ 'cloudflare-r2-tfstate': JSON.stringify(R2) }),
    });
    expect(c.env).toEqual({
      CLOUDFLARE_API_TOKEN: TOKEN,
      AWS_ACCESS_KEY_ID: R2.accessKeyId,
      AWS_SECRET_ACCESS_KEY: R2.secretAccessKey,
    });
  });

  it('never reads a Cloudflare token from the Keychain: the Mac holds none', () => {
    const asked: string[] = [];
    const k = keychain({
      'cloudflare-api-token': `${TOKEN}\n`,
      'cloudflare-r2-tfstate': JSON.stringify(R2),
    });
    const src = {
      env: {},
      keychainHas: (n: string) => {
        asked.push(n);
        return k.keychainHas(n);
      },
      keychainRead: k.keychainRead,
    };
    expect(() => tfCredentials(src)).toThrow('CLOUDFLARE_API_TOKEN is not set');
    expect(asked).not.toContain('cloudflare-api-token');
  });

  it('refuses a malformed state entry without quoting it', () => {
    const src = { env: {}, ...keychain({ 'cloudflare-r2-tfstate': 'not-json-Saltmarsh' }) };
    const error = (() => {
      try {
        stateCredentials(src);
      } catch (e) {
        return String(e);
      }
      return '';
    })();
    expect(error).toContain('is not JSON');
    expect(error).not.toContain('Saltmarsh');
  });

  it('writes one state key per environment at the account’s R2 endpoint', () => {
    expect(backendConfig('staging', ACCOUNT, 'cw-tfstate')).toBe(
      `bucket    = "cw-tfstate"\nkey       = "cloudflare/staging.tfstate"\nendpoints = { s3 = "https://${ACCOUNT}.r2.cloudflarestorage.com" }\n`,
    );
    expect(() => backendConfig('prod', 'not-an-account', 'cw-tfstate')).toThrow('32 hex');
    expect(() => backendConfig('prod', ACCOUNT, 'x" ; evil = "1')).toThrow('bucket name');
  });
});

describe("a deployment's terraform.tfvars", () => {
  it('reads the three names, skipping comments and blank lines', () => {
    const raw =
      '# names\n\nname_prefix = "staging "\nrouter_script_name = "board-router-staging"\nshare_link_script_name = "share-link-gate-staging"\n';
    expect(parseEnvNames(raw)).toEqual({
      name_prefix: 'staging ',
      router_script_name: 'board-router-staging',
      share_link_script_name: 'share-link-gate-staging',
    });
  });

  it('refuses a line it does not understand, and a missing name', () => {
    expect(() => parseEnvNames('name_prefix = ""\nrouter_script_name = var.x\n')).toThrow(
      'not key = "value"',
    );
    expect(() => parseEnvNames('name_prefix = ""\nrouter_script_name = "r"\n')).toThrow(
      'no share_link_script_name',
    );
  });
});

describe('planSummary', () => {
  const rc = (address: string, actions: string[], extra: Record<string, unknown> = {}) => ({
    address,
    mode: 'managed',
    change: { actions, after: { secret: 'value-Saltmarsh' }, ...extra },
  });

  it('names each change by address and verb, and no value', () => {
    const shown = JSON.stringify({
      resource_changes: [
        rc('a.x', ['update'], { importing: { id: '1' } }),
        rc('b.y', ['create']),
        rc('c.z', ['delete', 'create']),
        rc('d.w', ['delete']),
        rc('e.v', ['no-op']),
        { address: 'data.f', mode: 'data', change: { actions: ['read'] } },
      ],
    });
    const s = planSummary(shown, 'prod');
    expect(s).toBe(
      [
        'Cloudflare plan for prod: 1 to import, 1 to add, 0 to change, 1 to replace, 1 to destroy.',
        '',
        '- add `b.y`',
        '- destroy `d.w`',
        '- import and change `a.x`',
        '- replace `c.z`',
        '',
      ].join('\n'),
    );
    expect(s).not.toContain('Saltmarsh');
  });

  it('numbers the keys where the summary is public, the same key the same number', () => {
    const shown = JSON.stringify({
      resource_changes: [
        rc('tunnel.a["saltmarsh"]', ['create']),
        rc('dns.b["saltmarsh"]', ['create']),
        rc('dns.b["river\\"bend"]', ['update']),
        rc('list.c[0]', ['create']),
      ],
    });
    const s = planSummary(shown, 'prod', { hideKeys: true });
    expect(s.split('\n').slice(2, -1)).toEqual([
      '- add `dns.b["#2"]`',
      '- add `list.c[0]`',
      '- add `tunnel.a["#2"]`',
      '- change `dns.b["#1"]`',
    ]);
    expect(planSummary(shown, 'prod')).toContain('tunnel.a["saltmarsh"]');
  });

  it('says so when nothing changes', () => {
    expect(
      planSummary(JSON.stringify({ resource_changes: [rc('e.v', ['no-op'])] }), 'staging'),
    ).toContain('No changes.');
    expect(verbOf(rc('e.v', ['update']))).toBe('change');
  });
});

const OUTPUT = {
  access: {
    value: { riverbend: { aud: 'aud-r', hosts: ['riverbend-workspaces.harborlight.test'] } },
  },
  access_team_domain: { value: 'harborlight.cloudflareaccess.com' },
  tunnels: {
    value: {
      riverbend: {
        account_id: 'f'.repeat(32),
        id: '11111111-2222-4333-8444-555555555555',
        name: 'cw-riverbend',
        origin: 'riverbend-origin.harborlight.test',
        public_host: 'riverbend-workspaces.harborlight.test',
      },
      saltmarsh: { id: 7 },
    },
  },
};

describe('the outputs machine:deploy reads', () => {
  it('keeps only well-formed entries', () => {
    const o = parseOutputs(JSON.stringify(OUTPUT));
    expect(Object.keys(o.tunnels)).toEqual(['riverbend']);
    expect(o.access.riverbend?.aud).toBe('aud-r');
    expect(o.accessTeamDomain).toBe('harborlight.cloudflareaccess.com');
    expect(parseOutputs('{}')).toEqual({
      access: {},
      accessTeamDomain: null,
      tunnels: {},
      routerRoutes: {},
    });
  });

  it('reads the router route for each project host, and drops a malformed one', () => {
    const o = parseOutputs(
      JSON.stringify({
        ...OUTPUT,
        router_routes: {
          value: { riverbend: 'riverbend-workspaces.harborlight.test/*', saltmarsh: 7 },
        },
      }),
    );
    expect(o.routerRoutes).toEqual({ riverbend: 'riverbend-workspaces.harborlight.test/*' });
  });

  function io(over: Partial<OutputIo> = {}) {
    const calls: Array<{ args: string[]; env: Record<string, string> }> = [];
    const written: Record<string, string> = {};
    const o: OutputIo = {
      env: {
        AWS_ACCESS_KEY_ID: R2.accessKeyId,
        AWS_SECRET_ACCESS_KEY: R2.secretAccessKey,
        CLOUDFLARE_API_TOKEN: TOKEN,
      },
      ...keychain({}),
      backendExists: () => false,
      writeBackend: (p, c) => {
        written[p] = c;
      },
      terraform: (args, env) => {
        calls.push({ args, env });
        return { status: 0, stdout: args[0] === 'output' ? JSON.stringify(OUTPUT) : '' };
      },
      ...over,
    };
    return { o, calls, written };
  }

  it('reads them with the state credential only, building the backend from CLOUDFLARE_ACCOUNT_ID', () => {
    const { o, calls, written } = io();
    o.env.CLOUDFLARE_ACCOUNT_ID = ACCOUNT;
    expect(Object.keys(readOutputs('prod', o).tunnels)).toEqual(['riverbend']);
    expect(calls.map((c) => c.args[0])).toEqual(['init', 'output']);
    for (const c of calls) {
      expect(c.env).toEqual({
        AWS_ACCESS_KEY_ID: R2.accessKeyId,
        AWS_SECRET_ACCESS_KEY: R2.secretAccessKey,
      });
    }
    expect(Object.values(written).join()).toContain('cloudflare/prod.tfstate');
  });

  it('a 401 or 403 from the state bucket is a refusal; any other init failure is not', () => {
    const failing = (stderr: string) =>
      io({
        terraform: () => ({ status: 1, stdout: '', stderr }),
      }).o;
    for (const stderr of [
      'operation error S3: ListObjectsV2, https response error StatusCode: 401, api error Unauthorized',
      'api error AccessDenied: Access Denied',
      'operation error S3: HeadObject, https response error StatusCode: 403',
    ]) {
      const o = failing(stderr);
      o.env.CLOUDFLARE_ACCOUNT_ID = ACCOUNT;
      expect(() => readOutputs('prod', o)).toThrow(StateRefused);
    }
    for (const stderr of [
      'dial tcp: lookup r2.example: no such host',
      'operation error S3: ListObjectsV2, https response error StatusCode: 503',
      '',
    ]) {
      const o = failing(stderr);
      o.env.CLOUDFLARE_ACCOUNT_ID = ACCOUNT;
      let thrown: unknown;
      try {
        readOutputs('prod', o);
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect(thrown).not.toBeInstanceOf(StateRefused);
    }
  });

  it('refuses, saying what to run, with no backend file and no account id', () => {
    const { o, calls } = io();
    expect(() => readOutputs('prod', o)).toThrow('bun run cf:plan prod');
    expect(calls).toEqual([]);
  });
});
