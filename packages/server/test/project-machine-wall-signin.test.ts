/**
 * The daily wall report on a project with no Cloudflare Access application
 * (`wall-signin.ts`) and on push repos the machine list does not give a
 * project (`wall-push-listed.ts`). The settings go through the probe's own
 * reader, `readFacts`, on a stand-in process; nothing here calls Fly,
 * GitHub or Cloudflare.
 */
import { describe, expect, it } from 'bun:test';
import type { TfOutputs } from '../../../infra/cloudflare/outputs.ts';
import { type MachineFacts, readFacts } from '../../../infra/project-machine/machine-facts.ts';
import type { Machine } from '../../../infra/project-machine/machines.ts';
import { factsReader } from '../../../infra/project-machine/wall-drift-read.ts';
import { settingsRows } from '../../../infra/project-machine/wall-drift.ts';
import { pushListedRows } from '../../../infra/project-machine/wall-push-listed.ts';
import { cloudflareRows } from '../../../infra/project-machine/wall-report.ts';
import { ownSignIn } from '../../../infra/project-machine/wall-signin.ts';
import { encodePushKeys } from '../src/git-push/credential.ts';
import { ed25519Pair } from '../src/provisioning/push-keys.ts';

const HOST = 'riverbend.harborlight.test';
const CLIENT_SECRET = 'fixture-client-secret-saltmarsh';

/** What `machine:deploy` sets on a project with no Access application. */
const DEPLOYED: Record<string, string> = {
  CW_OWNER_EMAIL: 'alice@example.com',
  CW_PUBLIC_BASE_URL: `https://${HOST}`,
  CW_PROXIED_TRUSTED_HOSTS: HOST,
  CW_LOOPBACK_SKIPS_ACCESS: '1',
  CW_SIGNIN: 'better-auth',
  CW_SIGNIN_ORIGIN: `https://${HOST}`,
  CW_GOOGLE_CLIENT_ID: 'fixture-client-id',
  CW_GOOGLE_CLIENT_SECRET: CLIENT_SECRET,
};

/** The facts the probe reads off a machine whose server has this environment. */
function probed(env: Record<string, string>, policy: string | null = null): MachineFacts {
  return readFacts({
    procs: () => [
      { pid: 7, ppid: 1, uid: 0, cmdline: ['bash', '/app/entrypoint.sh'], environ: () => ({}) },
      {
        pid: 20,
        ppid: 7,
        uid: 10001,
        cmdline: ['bun', '/app/packages/server/src/bin.ts'],
        environ: () => env,
      },
    ],
    read: (path) =>
      path === '/etc/passwd'
        ? 'cw:x:10001:10001::/home/cw:/bin/sh\n'
        : path.endsWith('git-push.json')
          ? policy
          : null,
    leadEnv: () => ({}),
    dirs: () => [],
    publicKey: () => null,
  });
}
const without = (...names: string[]) =>
  Object.fromEntries(Object.entries(DEPLOYED).filter(([k]) => !names.includes(k)));

const OUTPUTS: TfOutputs = {
  access: { harborlight: { aud: 'aud-h', hosts: ['harborlight.harborlight.test'] } },
  accessTeamDomain: 'harborlight.cloudflareaccess.com',
  tunnels: Object.fromEntries(
    ['harborlight', 'riverbend'].map((p) => [
      p,
      {
        account_id: 'f'.repeat(32),
        id: '11111111-2222-4333-8444-555555555555',
        name: `cw-${p}`,
        origin: `${p}-origin.harborlight.test`,
        public_host: `${p}.harborlight.test`,
      },
    ]),
  ),
  routerRoutes: {
    harborlight: 'harborlight.harborlight.test/*',
    riverbend: `${HOST}/*`,
  },
};
const EXPECTED = new Map(
  ['CW_OWNER_EMAIL', 'CW_PUBLIC_BASE_URL', 'CW_PROXIED_TRUSTED_HOSTS'].map((n) => [
    n,
    DEPLOYED[n] ?? '',
  ]),
);

const CHECKS = [
  'Access application',
  'tunnel host behind its own Access app',
  'router route behind its own Access app',
  'CF_ACCESS_TEAM_DOMAIN',
  'CF_ACCESS_AUD',
  'CF_ACCESS_HOST_AUDS',
];

/** The six checks on Riverbend, which has no Access application. */
function six(facts: MachineFacts | null) {
  const rows = [
    ...cloudflareRows(OUTPUTS, ['harborlight', 'riverbend'], (p) =>
      p === 'riverbend' ? facts : null,
    ),
    ...(facts ? settingsRows('riverbend', EXPECTED, facts, ownSignIn(facts, HOST)) : []),
  ].filter((r) => r.project === 'riverbend');
  return {
    failed: rows.filter((r) => !r.ok).map((r) => r.check),
    checks: rows.map((r) => r.check),
    text: JSON.stringify(rows),
  };
}

describe('a project with no Access application', () => {
  it("passes every Access check when the board's own sign-in is on at its address", () => {
    const facts = probed(DEPLOYED);
    const r = six(facts);
    expect(r.failed).toEqual([]);
    expect(r.checks).toEqual(expect.arrayContaining(CHECKS));
    // The probe carries the mode and the address back, and no part of the client.
    expect(JSON.stringify(facts)).not.toContain('fixture-client');
  });

  for (const [title, env, why] of [
    ['with neither', without('CW_SIGNIN'), 'sign-in is off'],
    ['with CW_SIGNIN=access', { ...DEPLOYED, CW_SIGNIN: 'access' }, 'sign-in is off'],
    ['with a mode the server does not know', { ...DEPLOYED, CW_SIGNIN: 'on' }, 'refuses'],
    ['without the Google client secret', without('CW_GOOGLE_CLIENT_SECRET'), 'refuses'],
    ['without a sign-in address', without('CW_SIGNIN_ORIGIN'), 'refuses'],
    ['with CW_SIGNIN=both', { ...DEPLOYED, CW_SIGNIN: 'both' }, 'CW_SIGNIN is both'],
    [
      'with sign-in on another address',
      { ...DEPLOYED, CW_SIGNIN_ORIGIN: 'https://saltmarsh.harborlight.test' },
      `is not on ${HOST}`,
    ],
  ] as Array<[string, Record<string, string>, string]>) {
    it(`fails all six ${title}`, () => {
      const r = six(probed(env));
      expect(r.failed).toEqual(CHECKS);
      expect(r.text).toContain(why);
    });
  }

  it('fails when the machine, its server or its sign-in could not be read', () => {
    const cfChecks = CHECKS.slice(0, 3);
    expect(six(null).failed).toEqual(cfChecks);
    expect(six({ ...probed(DEPLOYED), server: null }).failed).toEqual([
      ...cfChecks,
      'board server',
    ]);
    // A probe from an image older than the check says nothing about sign-in.
    const { signIn: _signIn, ...older } = probed(DEPLOYED);
    expect(six(older).failed).toEqual(CHECKS);
    expect(six(probed({})).failed).toEqual(expect.arrayContaining(CHECKS));
  });

  it('fails when the server does not trust the address sign-in is on', () => {
    const r = six(probed(without('CW_PROXIED_TRUSTED_HOSTS')));
    expect(r.failed).toEqual([...CHECKS, 'CW_PROXIED_TRUSTED_HOSTS']);
    expect(r.text).toContain(`does not trust ${HOST}`);
  });

  it('fails an Access setting left on its server', () => {
    const r = six(probed({ ...DEPLOYED, CF_ACCESS_AUD: 'aud-old' }));
    expect(r.failed).toEqual(CHECKS);
    expect(r.text).toContain('still has CF_ACCESS_AUD');
    expect(r.text).not.toContain('aud-old');
  });
});

describe('a project with an Access application', () => {
  const harborlight = (outputs: TfOutputs, facts: MachineFacts | null) =>
    cloudflareRows(outputs, ['harborlight'], () => facts).filter(
      (r) => r.project === 'harborlight',
    );

  it('is judged on its application alone, whatever its machine says of sign-in', () => {
    const rows = harborlight(OUTPUTS, null);
    expect(rows.filter((r) => !r.ok)).toEqual([]);
    expect(rows[0]?.answer).toBe('gates harborlight.harborlight.test');
    const ungated = {
      ...OUTPUTS,
      access: { harborlight: { aud: 'aud-h', hosts: ['saltmarsh.harborlight.test'] } },
    };
    const on = probed({ ...DEPLOYED, CW_SIGNIN_ORIGIN: 'https://harborlight.harborlight.test' });
    expect(
      harborlight(ungated, on)
        .filter((r) => !r.ok)
        .map((r) => r.check),
    ).toEqual(['tunnel host behind its own Access app', 'router route behind its own Access app']);
  });

  it('still fails an Access setting with no source, own sign-in or not', () => {
    const rows = settingsRows('harborlight', EXPECTED, probed(DEPLOYED), null);
    expect(rows.filter((r) => !r.ok).map((r) => `${r.check}: ${r.answer}`)).toEqual(
      CHECKS.slice(3).map((n) => `${n}: no source to compare with`),
    );
  });
});

it('each machine is asked once for its facts, and one that fails stays unread', () => {
  const asked: string[] = [];
  const facts = factsReader((app) => {
    asked.push(app);
    if (app === 'cw-saltmarsh') throw new Error('fly ssh console failed');
    return JSON.stringify(probed(DEPLOYED));
  });
  expect(facts('riverbend')?.signIn).toEqual({
    state: 'on',
    mode: 'better-auth',
    origin: `https://${HOST}`,
  });
  expect([facts('riverbend') !== null, facts('saltmarsh'), facts('saltmarsh')]).toEqual([
    true,
    null,
    null,
  ]);
  expect(asked).toEqual(['cw-riverbend', 'cw-saltmarsh']);
});

describe('push repos against the private machine list', () => {
  const policy = (...repos: string[]) =>
    JSON.stringify({
      boards: { 'w-riverbend': { repos: repos.map((repo) => ({ repo, approval: true })) } },
    });
  const keysFor = (...repos: string[]) => ({
    ...DEPLOYED,
    CW_GITHUB_PUSH_KEYS: encodePushKeys(
      new Map(repos.map((r) => [r, ed25519Pair('fixture').privateKey])),
    ),
  });
  const listed: Machine[] = [
    { number: 7, project: 'riverbend', tunnel: 'named', pushRepos: ['Alice/riverbend'] },
  ];
  const judge = (facts: MachineFacts, machines = listed) =>
    pushListedRows(machines, new Map([['riverbend', facts]])).map(
      (r) => `${r.project} ${r.ok ? 'PASS' : 'FAIL'} ${r.answer}`,
    );

  it('passes a listed repo, whatever the case of its name, and a machine that names none', () => {
    const facts = probed(keysFor('alice/riverbend'), policy('alice/Riverbend'));
    expect(judge(facts)).toEqual(['riverbend PASS yes']);
    expect(JSON.stringify(facts)).not.toContain('PRIVATE KEY');
    expect(judge(probed(DEPLOYED))).toEqual(['riverbend PASS none named']);
  });

  it('fails a repo in git-push.json or with a write deploy key that the list does not give', () => {
    expect(judge(probed(DEPLOYED, policy('alice/riverbend', 'bob/saltmarsh')))).toEqual([
      'riverbend FAIL not on the list: bob/saltmarsh (git-push.json)',
    ]);
    expect(judge(probed(keysFor('alice/riverbend', 'bob/saltmarsh')))).toEqual([
      'riverbend FAIL not on the list: bob/saltmarsh (a deploy key)',
    ]);
    const both = probed(keysFor('bob/saltmarsh'), policy('bob/saltmarsh'));
    expect(judge(both, [])).toEqual([
      'riverbend FAIL not on the list: bob/saltmarsh (git-push.json, a deploy key)',
    ]);
  });

  it('fails what it could not read', () => {
    const { pushKeyRepos: _repos, ...older } = probed(DEPLOYED);
    for (const facts of [
      older,
      probed({}),
      probed({ ...DEPLOYED, CW_GITHUB_PUSH_KEYS: 'not-keys' }),
      probed(DEPLOYED, '{"boards": 7}'),
    ])
      expect(judge(facts)[0]).toStartWith('riverbend FAIL');
  });
});
