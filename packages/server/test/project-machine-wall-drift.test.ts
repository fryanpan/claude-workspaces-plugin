/**
 * The daily wall report's drift checks: the on-machine reader
 * (`machine-facts.ts`), the judges (`wall-drift.ts`) and the reads that feed
 * them (`wall-drift-read.ts`), each against stand-ins. Nothing here calls
 * Fly, GitHub or Cloudflare, or reads a real machine.
 */
import { describe, expect, it } from 'bun:test';
import type { TfOutputs } from '../../../infra/cloudflare/outputs.ts';
import type { StaticVars } from '../../../infra/cloudflare/vars.ts';
import {
  type FactsIo,
  type MachineFacts,
  githubRepos,
  readFacts,
} from '../../../infra/project-machine/machine-facts.ts';
import {
  type DriftIo,
  driftRows,
  ownerEmailOnly,
} from '../../../infra/project-machine/wall-drift-read.ts';
import {
  deployKeyRows,
  flyRows,
  gitPushRows,
  ingressRows,
  oneAddressRows,
  planRows,
  serviceTokenRows,
  settingsRows,
  uidRows,
} from '../../../infra/project-machine/wall-drift.ts';

const OWNER = 'alice@example.com';
const HOST = 'riverbend.harborlight.test';
const PUB = 'ssh-ed25519 AAAAC3NzaRiverbendFixtureKey';

/** What `machine:deploy` would set on Riverbend's server. */
const EXPECTED = new Map([
  ['CW_OWNER_EMAIL', OWNER],
  ['CW_PUBLIC_BASE_URL', `https://${HOST}`],
  ['CF_ACCESS_TEAM_DOMAIN', 'harborlight.cloudflareaccess.com'],
  ['CF_ACCESS_AUD', 'aud-r'],
  ['CF_ACCESS_HOST_AUDS', JSON.stringify({ [HOST]: 'aud-r' })],
  ['CW_PROXIED_TRUSTED_HOSTS', HOST],
]);

/** A machine set up exactly as the deploy sets one up. */
function facts(over: Partial<MachineFacts> = {}): MachineFacts {
  return {
    server: {
      ...Object.fromEntries(EXPECTED),
      CW_LOOPBACK_SKIPS_ACCESS: '1',
      CW_LOOPBACK_ALLOWED_UIDS: '10001',
      CW_LOOPBACK_EDGE_UIDS: '10002',
    },
    cloudflared: 'named',
    users: [
      { name: 'cw', uid: 10001 },
      { name: 'cwtunnel', uid: 10002 },
      { name: 'lead', uid: 10004 },
    ],
    gitPush: {
      state: 'ok',
      rules: [{ board: 'w-riverbend', repo: 'alice/riverbend', approval: true }],
    },
    deployKey: PUB,
    repos: ['alice/riverbend'],
    lead: { tokenLabel: 'first-account', remoteControl: false },
    ...over,
  };
}

const failing = (rows: Array<{ check: string; answer: string; ok: boolean }>) =>
  rows.filter((r) => !r.ok).map((r) => `${r.check}: ${r.answer}`);

describe('the on-machine reader', () => {
  const io = (over: Partial<FactsIo> = {}): FactsIo => ({
    procs: () => [
      { pid: 7, ppid: 1, uid: 0, cmdline: ['bash', '/app/entrypoint.sh'], environ: () => ({}) },
      {
        pid: 20,
        ppid: 7,
        uid: 10001,
        cmdline: ['bun', 'run', '/app/packages/server/src/bin.ts', '--port', '8787'],
        environ: () => ({
          CW_OWNER_EMAIL: OWNER,
          CW_LOOPBACK_ALLOWED_UIDS: '10001',
          CW_GITHUB_PUSH_TOKEN: 'fixture-token-saltmarsh',
        }),
      },
      {
        pid: 21,
        ppid: 7,
        uid: 10002,
        cmdline: ['/usr/local/bin/cloudflared', 'tunnel', '--no-autoupdate', 'run'],
        environ: () => ({}),
      },
    ],
    read: (path) =>
      ({
        '/data/cw/git-push.json': JSON.stringify({
          boards: { 'w-riverbend': { repos: [{ repo: 'alice/riverbend', approval: true }] } },
        }),
        '/data/lead/work/riverbend/.git/config':
          '[remote "origin"]\n\turl = git@github.com:alice/riverbend.git\n',
        '/etc/passwd':
          'root:x:0:0::/root:/bin/sh\ncw:x:10001:10001::/home/cw:/bin/sh\nlead:x:10004:10004::/home/lead:/bin/sh\nnobody:x:65534:65534::/:/bin/false\n',
      })[path] ?? null,
    leadEnv: () => ({}),
    dirs: () => ['/data/lead/work/riverbend'],
    publicKey: () => `${PUB} lead@riverbend\n`,
    ...over,
  });

  it('keeps only the named server settings, and the public half of the deploy key', () => {
    const f = readFacts(io());
    expect(f.server).toEqual({ CW_OWNER_EMAIL: OWNER, CW_LOOPBACK_ALLOWED_UIDS: '10001' });
    expect(JSON.stringify(f)).not.toContain('fixture-token-saltmarsh');
    expect(f.cloudflared).toBe('named');
    expect(f.users).toEqual([
      { name: 'cw', uid: 10001 },
      { name: 'lead', uid: 10004 },
    ]);
    expect(f.gitPush).toEqual({
      state: 'ok',
      rules: [{ board: 'w-riverbend', repo: 'alice/riverbend', approval: true }],
    });
    expect(f.deployKey).toBe(PUB);
    expect(f.repos).toEqual(['alice/riverbend']);
  });

  it('names a board whose repos the Mac holds, and never its key hash', () => {
    const keySha256 = 'ab'.repeat(32);
    const read = io().read;
    const f = readFacts(
      io({
        read: (path: string) =>
          path.endsWith('git-push.json')
            ? JSON.stringify({ boards: { 'w-saltmarsh': { proxy: { keySha256 }, repos: [] } } })
            : read(path),
      }),
    );
    expect(f.gitPush).toEqual({ state: 'ok', rules: [], relayed: ['w-saltmarsh'] });
    expect(JSON.stringify(f)).not.toContain(keySha256);
    const rows = gitPushRows('saltmarsh', f);
    expect(rows.map((r) => r.answer)).toEqual([
      "board w-saltmarsh: the repos in the Mac's git-relay.json; a .github/ change waits",
    ]);
    expect(failing(rows)).toEqual([]);
  });

  it('says when there is no server, a quick tunnel, or a policy that does not parse', () => {
    const f = readFacts(
      io({
        procs: () => [
          {
            pid: 21,
            ppid: 7,
            uid: 10002,
            cmdline: ['cloudflared', 'tunnel', '--url', 'http://localhost:8787'],
            environ: () => ({}),
          },
        ],
        read: (p) => (p === '/data/cw/git-push.json' ? '{"boards": 7}' : null),
        publicKey: () => null,
      }),
    );
    expect([f.server, f.cloudflared, f.gitPush.state, f.deployKey]).toEqual([
      null,
      'quick',
      'unparseable',
      null,
    ]);
    expect(
      githubRepos('url = https://github.com/bob/harborlight\nurl = git@gitlab.com:x/y.git'),
    ).toEqual(['bob/harborlight']);
  });
});

describe('the drift judges', () => {
  it('a machine set up as the deploy sets it up passes every check', () => {
    const f = facts();
    expect(failing(settingsRows('riverbend', EXPECTED, f))).toEqual([]);
    expect(failing(uidRows('riverbend', f))).toEqual([]);
    expect(failing(gitPushRows('riverbend', f))).toEqual([]);
    const keys = { 'alice/riverbend': [{ key: `${PUB} deploy`, read_only: true }] };
    expect(failing(deployKeyRows('riverbend', f, keys))).toEqual([]);
    const ingress = {
      ingress: [
        { hostname: HOST, service: 'http://localhost:8787' },
        { service: 'http_status:404' },
      ],
    };
    expect(failing(ingressRows('riverbend', HOST, ingress, f))).toEqual([]);
  });

  it('reports a changed audience, a widened trusted list and an unset host list, printing no value', () => {
    const f = facts();
    const server = {
      ...f.server,
      CF_ACCESS_AUD: 'aud-other',
      CW_PROXIED_TRUSTED_EMAILS: `${OWNER},bob@example.com`,
      CW_PROXIED_TRUSTED_HOSTS: undefined,
    };
    const rows = settingsRows('riverbend', EXPECTED, { ...f, server });
    expect(failing(rows)).toEqual([
      'CF_ACCESS_AUD: differs from the deploy',
      'CW_PROXIED_TRUSTED_HOSTS: not set on the server',
      'CW_PROXIED_TRUSTED_EMAILS: 1 address(es) besides the owner',
    ]);
    expect(JSON.stringify(rows)).not.toContain('bob@example.com');
    expect(JSON.stringify(rows)).not.toContain('aud-other');
  });

  it('passes a door that admits cw alone, and the tunnel only through the edge', () => {
    const rows = uidRows('riverbend', facts());
    expect(failing(rows)).toEqual([]);
    expect(rows.map((r) => r.answer)).toEqual(['cw 10001', 'cwtunnel 10002']);
  });

  it('fails a door that still admits root, or admits the lead (review M3)', () => {
    const f = facts();
    for (const [allowed, answer] of [
      ['0,10001', 'root 0, cw 10001'],
      ['10001,10004', 'cw 10001, lead 10004'],
      ['', 'off: every uid is admitted'],
    ]) {
      const rows = uidRows('riverbend', {
        ...f,
        server: { ...f.server, CW_LOOPBACK_ALLOWED_UIDS: allowed },
      });
      expect(failing(rows)).toEqual([`loopback admits cw alone: ${answer}`]);
    }
  });

  it('fails an edge list that names anybody but the tunnel', () => {
    const f = facts();
    const rows = uidRows('riverbend', {
      ...f,
      server: { ...f.server, CW_LOOPBACK_EDGE_UIDS: '10002,10004' },
    });
    expect(failing(rows)).toEqual([
      'loopback admits the tunnel alone through the edge: cwtunnel 10002, lead 10004',
    ]);
  });

  it('lists a push without approval as intended, and fails a policy the server cannot read', () => {
    const f = facts({
      gitPush: {
        state: 'ok',
        rules: [{ board: 'w-riverbend', repo: 'alice/riverbend', approval: false }],
      },
    });
    const rows = gitPushRows('riverbend', f);
    expect(failing(rows)).toEqual([]);
    expect(rows[0]?.answer).toBe(
      'board w-riverbend: pushes without approval; a .github/ change waits',
    );
    expect(
      gitPushRows('riverbend', facts({ gitPush: { state: 'absent', rules: [] } }))[0]?.ok,
    ).toBe(true);
    expect(
      gitPushRows('riverbend', facts({ gitPush: { state: 'unparseable', rules: [] } }))[0]?.ok,
    ).toBe(false);
  });

  it('reports a deploy key that can write, or that is on no repo it looked at', () => {
    const f = facts();
    expect(
      failing(
        deployKeyRows('riverbend', f, { 'alice/riverbend': [{ key: PUB, read_only: false }] }),
      ),
    ).toEqual(['deploy key is read-only: alice/riverbend: can write']);
    expect(failing(deployKeyRows('riverbend', f, { 'alice/riverbend': null }))).toEqual([
      'deploy key is read-only: not found on alice/riverbend (could not read alice/riverbend)',
    ]);
    expect(deployKeyRows('riverbend', facts({ deployKey: null }), {})[0]?.ok).toBe(true);
  });

  it('reports ingress that serves another host, an extra rule, or a quick tunnel', () => {
    const f = facts();
    const wide = {
      ingress: [
        { hostname: HOST, service: 'http://localhost:8787' },
        { hostname: 'harborlight.harborlight.test', service: 'http://localhost:8787' },
        { service: 'http_status:404' },
      ],
    };
    expect(failing(ingressRows('riverbend', HOST, wide, f))).toEqual([
      'tunnel ingress: 3 rule(s), not the expected two',
    ]);
    expect(failing(ingressRows('riverbend', HOST, null, facts({ cloudflared: 'quick' })))).toEqual([
      'cloudflared: quick',
      'tunnel ingress: could not be read',
    ]);
  });

  it('checks each Fly app for its own network and nothing published', () => {
    const view = {
      apps: [
        { Name: 'cw-harborlight', Network: 'cw-harborlight' },
        { Name: 'cw-riverbend', Network: 'cw-harborlight' },
      ],
      ips: { 'cw-riverbend': [{ Type: 'v6' }, { Type: 'private_v6' }] },
      machines: {
        'cw-harborlight': [{ id: 'm1', config: { services: [{ internal_port: 8787 }] } }],
      },
    };
    expect(failing(flyRows(['harborlight', 'riverbend'], view))).toEqual([
      'Fly network: cw-harborlight, shared with cw-riverbend',
      'no Fly service: services on m1',
      'Fly network: cw-harborlight, shared with cw-harborlight',
      'no public address: public: v6',
    ]);
    expect(
      failing(flyRows(['riverbend'], { apps: [{ Name: 'cw-riverbend' }], ips: {}, machines: {} })),
    ).toEqual(['Fly network: Fly did not name it']);
  });

  it('needs ONE_ADDRESS_ORIGIN once there is a second origin', () => {
    const v = {
      project_origins: { riverbend: 'riverbend-origin.harborlight.test' },
      board_origins: { 'mac.harborlight.test': ['w-1'] },
      one_address_origin: '',
    };
    expect(failing(oneAddressRows(v))).toEqual(['ONE_ADDRESS_ORIGIN: unset with 2 origin(s)']);
    expect(failing(oneAddressRows({ ...v, one_address_origin: 'mac.harborlight.test' }))).toEqual(
      [],
    );
    expect(failing(oneAddressRows({ ...v, project_origins: {} }))).toEqual([]);
  });

  it('reports a service token two projects admit', () => {
    const p = (tokens: string[]) => ({
      hosts: [],
      emails: [],
      email_domains: [],
      service_tokens: tokens,
    });
    expect(
      failing(serviceTokenRows({ harborlight: p(['home-feed']), riverbend: p(['home-feed']) })),
    ).toEqual(["service token is one project's: home-feed: harborlight, riverbend"]);
  });

  it('reads the Cloudflare plan: no changes passes, each change is a row, no plan fails', () => {
    expect(planRows(0, 'Cloudflare plan for prod: ...\n\nNo changes.\n')[0]?.ok).toBe(true);
    expect(failing(planRows(0, 'head\n\n- change `module.stack.module.access.x`\n'))).toEqual([
      'Cloudflare drifted from the config: change `module.stack.module.access.x`',
    ]);
    expect(planRows(1, '')[0]?.ok).toBe(false);
  });
});

describe('the reads behind them', () => {
  const outputs: TfOutputs = {
    access: { riverbend: { aud: 'aud-r', hosts: [HOST] } },
    accessTeamDomain: 'harborlight.cloudflareaccess.com',
    tunnels: {
      riverbend: {
        account_id: 'f'.repeat(32),
        id: '11111111-2222-4333-8444-555555555555',
        name: 'cw-riverbend',
        origin: 'riverbend-origin.harborlight.test',
        public_host: HOST,
      },
    },
  };

  function io(over: Partial<DriftIo> = {}): { io: DriftIo; asked: string[] } {
    const asked: string[] = [];
    const base: DriftIo = {
      fly: <T>(args: string[]) => {
        asked.push(`fly ${args.join(' ')}`);
        return [] as T;
      },
      apps: () => [{ Name: 'cw-riverbend', Network: 'cw-riverbend' }],
      exec: (app, command) => {
        asked.push(`${app}: ${command.split(' ').at(-1)}`);
        return `Connecting...\n${JSON.stringify(facts())}\n`;
      },
      repoKeys: (repo) => {
        asked.push(`keys ${repo}`);
        return [{ key: PUB, read_only: true }];
      },
      ingress: async () => ({
        ingress: [
          { hostname: HOST, service: 'http://localhost:8787' },
          { service: 'http_status:404' },
        ],
      }),
      expected: () => EXPECTED,
      routerVars: () =>
        ({
          project_origins: { riverbend: 'riverbend-origin.harborlight.test' },
          board_origins: {},
          one_address_origin: '',
          access_projects: {},
        }) as unknown as StaticVars,
      plan: async () => ({ status: 0, summary: 'No changes.\n' }),
      // CI's Fly tokens as `fly:ci-tokens` leaves them (wall-ci-tokens.test.ts).
      github: () => ({
        repoSecrets: [],
        environments: ['fly-p7', 'fly-appkit-staging'].map((name) => ({
          name,
          mainOnly: true,
          secrets: [{ name: 'FLY_DEPLOY_TOKEN', updated_at: '2026-11-01T00:00:00Z' }],
        })),
      }),
      accessApps: async () => ({ apps: [], tokenNames: new Map() }),
      machines: () => [
        { number: 7, project: 'riverbend', tunnel: 'named', leadToken: 'first-account' },
      ],
      namePrefix: '',
      now: () => Date.UTC(2026, 10, 18),
    };
    return { io: { ...base, ...over }, asked };
  }

  it('a machine and account that match pass, and every read is one the report names', async () => {
    const { io: i, asked } = io();
    const rows = await driftRows(['riverbend'], outputs, i);
    expect(failing(rows)).toEqual([]);
    expect(rows.filter((r) => r.check === 'push repo is this project’s alone')).toEqual([
      { project: 'riverbend', check: 'push repo is this project’s alone', answer: 'yes', ok: true },
    ]);
    expect(asked).toEqual([
      'fly ips list --app cw-riverbend',
      'fly machine list --app cw-riverbend',
      'cw-riverbend: machine',
      'keys alice/riverbend',
    ]);
  });

  it('a lead with Remote Control on, which machines.json does not allow, fails its row', async () => {
    const { io: i } = io({
      exec: () =>
        JSON.stringify(facts({ lead: { tokenLabel: 'first-account', remoteControl: true } })),
    });
    expect(failing(await driftRows(['riverbend'], outputs, i))).toEqual([
      'Remote Control: on, and machines.json does not allow it',
    ]);
  });

  it('a project with a tunnel and no numbered entry fails: no deploy reaches it', async () => {
    const { io: i } = io({
      machines: () => [{ project: 'riverbend', tunnel: 'named', leadToken: 'first-account' }],
    });
    expect(failing(await driftRows(['riverbend'], outputs, i))).toEqual([
      'machine list: has a tunnel and no numbered entry, so no deploy reaches it',
    ]);
  });

  it('no CI read of fly apps list fails its own row and finds no app in it', async () => {
    const { io: i } = io({ apps: () => null });
    expect(failing(await driftRows(['riverbend'], outputs, i))).toEqual([
      'fly apps list: no CI read of it, so no app is found in it',
      'Fly app: cw-riverbend not in fly apps list',
    ]);
  });

  it('a machine that does not answer, a config it cannot read and a drifted plan all fail', async () => {
    const { io: i } = io({
      exec: () => {
        throw new Error('fly ssh console failed');
      },
      routerVars: () => {
        throw new Error('router.local.json is missing');
      },
      plan: async () => ({ status: 0, summary: '- change `module.stack.module.tunnel.y`\n' }),
    });
    expect(failing(await driftRows(['riverbend'], outputs, i))).toEqual([
      'machine probe: did not answer',
      'router and Access config: could not be read: router.local.json is missing',
      'Cloudflare drifted from the config: change `module.stack.module.tunnel.y`',
    ]);
  });
});

describe('the Keychain the drift read may touch', () => {
  it('answers for the owner address alone, so no token is ever read', () => {
    const asked: string[] = [];
    const src = ownerEmailOnly({
      keychainHas: (n) => {
        asked.push(`has ${n}`);
        return true;
      },
      keychainRead: (n) => {
        asked.push(`read ${n}`);
        return 'owner-value';
      },
    });
    expect(src.keychainHas('cw-board-owner-email')).toBe(true);
    expect(src.keychainRead('cw-board-owner-email')).toBe('owner-value');
    expect(src.keychainHas('cloudflare-api-token-read')).toBe(false);
    expect(src.keychainHas('cw-google-signin-client-secret')).toBe(false);
    expect(() => src.keychainRead('cloudflare-r2-tfstate-read')).toThrow('does not read');
    expect(asked).toEqual(['has cw-board-owner-email', 'read cw-board-owner-email']);
  });
});
