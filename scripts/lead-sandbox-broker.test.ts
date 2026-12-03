/**
 * A walled lead cannot read or write the two files that decide a broker
 * policy: the server's signing key (anyone who reads it can sign a policy)
 * and the policy store (anyone who writes it can put back a policy the owner
 * signed earlier, or delete one).
 *
 * Both live in prod's data dir, under the prod root the wall denies after
 * every other rule. The first half evaluates the generated profile the way
 * Seatbelt does — the last rule that matches decides — for the widest config
 * the parser accepts. The second half runs the profile under the real
 * `sandbox-exec`, and skips where there is none (Linux CI).
 *
 * A lead on a project machine is walled by its uid, not by this profile: the
 * data dir there is `/data/cw`, owned by `cw` and mode 0700
 * (`packages/server/test/project-machine-lead.test.ts`).
 */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { brokerPolicyPath } from '../packages/server/src/broker/policy-store.ts';
import { cookieKeyPath } from '../packages/server/src/share/link-session.ts';
import {
  type LeadSandboxConfig,
  type Machine,
  PROD_ROOT,
  SANDBOX_EXEC,
  buildProfile,
  parseConfig,
} from './lead-sandbox-lib.ts';

const HOME = '/fixture/home/saltmarsh';
const TWIN = '/fixture/data/saltmarsh';

/** A home whose `.claude`, `.local` and `dev` are symlinks onto a data volume, as on the owner's Mac. */
const fakeMachine: Machine = {
  home: HOME,
  uid: 501,
  realpath: (p) =>
    ['.claude', '.local', 'dev'].some((d) => p.startsWith(`${HOME}/${d}`))
      ? `${TWIN}${p.slice(HOME.length)}`
      : p,
};

/**
 * Every data dir prod can be installed with: `CW_DATA_DIR` under the prod
 * root, `<repo>/data` when the repo is prod's own checkout, and a
 * `CW_DATA_DIR` anywhere else, which the wall learns from the installed
 * launchd agent (`serverData`).
 */
function prodDataDirs(home: string): string[] {
  return [`${home}/${PROD_ROOT}/data`, `${home}/${PROD_ROOT}/repo/data`, elsewhere(home)];
}

function elsewhere(home: string): string {
  return `${home}/srv/cw-data`;
}

function brokerFiles(home: string): string[] {
  return prodDataDirs(home).flatMap((d) => [cookieKeyPath(d), brokerPolicyPath(d)]);
}

type Op = 'read' | 'write';

/**
 * What the profile answers for one path, by Seatbelt's own rule: start from
 * `(allow default)`, and the last rule whose operation and filter both match
 * decides.
 */
function decide(profile: string, path: string, op: Op): 'allow' | 'deny' {
  let verdict: 'allow' | 'deny' = 'allow';
  for (const line of profile.split('\n')) {
    const m = line.match(/^\((allow|deny) ([a-z*\- ]+?) \((subpath|literal|regex) #?"(.*)"\)\)/);
    if (!m) continue;
    const [, act, ops, kind, arg] = m as unknown as [
      string,
      'allow' | 'deny',
      string,
      string,
      string,
    ];
    const ruleOps = ops.split(' ');
    const opMatches =
      op === 'read'
        ? ruleOps.includes('file-read*') || ruleOps.includes('file-read-data')
        : ruleOps.includes('file-write*');
    if (!opMatches) continue;
    const hit =
      kind === 'subpath'
        ? path === arg || path.startsWith(`${arg}/`)
        : kind === 'literal'
          ? path === arg
          : new RegExp(arg).test(path);
    if (hit) verdict = act;
  }
  return verdict;
}

/** The widest lead the parser accepts: its grants name the home, the prod root and the data dir itself. */
function widestConfig(home: string, project: string): LeadSandboxConfig {
  const grants = [home, `${home}/Library`, `${home}/${PROD_ROOT}`, ...prodDataDirs(home)];
  const parsed = parseConfig(
    {
      leads: [
        {
          name: 'harborlight-lead',
          projects: [project],
          allow: grants,
          allowRead: [...grants, ...brokerFiles(home)],
        },
      ],
    },
    home,
  );
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.config;
}

function profileFor(config: LeadSandboxConfig, m: Machine): string {
  const lead = config.leads[0];
  if (!lead) throw new Error('fixture has no lead');
  return buildProfile(lead, config, m);
}

/** The same profile with the prod-root and data-dir denies taken out: the mutation the control runs. */
function withoutDataDenies(profile: string): string {
  return profile
    .split('\n')
    .filter((l) => !(l.endsWith(' ; prod') || l.endsWith(' ; a server data dir')))
    .join('\n');
}

describe('the generated profile keeps the broker key and policies from a walled lead', () => {
  const project = `${HOME}/dev/harborlight`;
  const installed: Machine = { ...fakeMachine, serverData: [elsewhere(HOME)] };
  const wide = profileFor(widestConfig(HOME, project), installed);

  it('denies reading and writing both files, under the widest grants the config takes', () => {
    for (const file of brokerFiles(HOME))
      for (const op of ['read', 'write'] as const)
        expect(decide(wide, file, op), `${op} ${file}`).toBe('deny');
  });

  it('denies them under a lead with no grants at all', () => {
    const plain = parseConfig({ leads: [{ name: 'harborlight-lead', projects: [project] }] }, HOME);
    if (!plain.ok) throw new Error(plain.error);
    const profile = profileFor(plain.config, installed);
    for (const file of brokerFiles(HOME))
      for (const op of ['read', 'write'] as const)
        expect(decide(profile, file, op), `${op} ${file}`).toBe('deny');
  });

  it('control: the same profile lets the lead read and write its own project', () => {
    for (const op of ['read', 'write'] as const)
      expect(decide(wide, `${project}/README.md`, op)).toBe('allow');
  });

  it('control: a data dir outside the prod root is open to a grant unless the wall was told of it', () => {
    const untold = profileFor(widestConfig(HOME, project), fakeMachine);
    for (const file of [cookieKeyPath(elsewhere(HOME)), brokerPolicyPath(elsewhere(HOME))])
      expect(decide(untold, file, 'read'), file).toBe('allow');
  });

  it('control: without the data denies, the widest grants would reach every file', () => {
    const open = withoutDataDenies(wide);
    expect(open).not.toBe(wide);
    for (const file of brokerFiles(HOME))
      for (const op of ['read', 'write'] as const)
        expect(decide(open, file, op), `${op} ${file}`).toBe('allow');
  });
});

const HAVE_SANDBOX = process.platform === 'darwin' && existsSync(SANDBOX_EXEC);
if (!HAVE_SANDBOX)
  console.warn(`lead-sandbox-broker: ${SANDBOX_EXEC} is missing, so the real-sandbox cases skip.`);

describe.skipIf(!HAVE_SANDBOX)('the broker files under the real sandbox-exec', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'lead-sandbox-broker-')));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const project = join(home, 'dev', 'harborlight');
  mkdirSync(project, { recursive: true });
  const files = brokerFiles(home);
  for (const f of files) {
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, 'not-a-real-value\n');
  }
  const m: Machine = {
    home,
    uid: 99999,
    serverData: [elsewhere(home)],
    realpath: (p) => {
      try {
        return realpathSync(p);
      } catch {
        return p;
      }
    },
  };
  const wide = profileFor(widestConfig(home, project), m);
  const walled = join(root, 'walled.sb');
  const opened = join(root, 'opened.sb');
  writeFileSync(walled, wide);
  writeFileSync(opened, withoutDataDenies(wide));
  const sh = (profile: string, script: string) =>
    spawnSync(SANDBOX_EXEC, ['-f', profile, '/bin/sh', '-c', script], {
      cwd: project,
      encoding: 'utf8',
    });

  it('cannot read, overwrite, delete or replace either file', () => {
    for (const f of files) {
      expect(sh(walled, `cat '${f}'`).status, `read ${f}`).not.toBe(0);
      expect(sh(walled, `echo forged > '${f}'`).status, `write ${f}`).not.toBe(0);
      expect(sh(walled, `rm -f '${f}'`).status, `delete ${f}`).not.toBe(0);
      expect(sh(walled, `mv '${f}' '${project}/taken'`).status, `move ${f}`).not.toBe(0);
      expect(readFileSync(f, 'utf8'), f).toBe('not-a-real-value\n');
    }
  });

  it('control: writes its own project, and reads every file once the data denies are gone', () => {
    expect(sh(walled, `echo ok > '${project}/new.txt' && cat '${project}/new.txt'`).stdout).toBe(
      'ok\n',
    );
    for (const f of files) expect(sh(opened, `cat '${f}'`).stdout, f).toBe('not-a-real-value\n');
  });
});
