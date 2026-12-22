/**
 * A deploy restarts each installed relay LaunchAgent whose code the pulled
 * range changed (`deploy-relays.ts`), and says so in the record.
 *
 * launchctl is a fake that records its argv; nothing here reaches launchd,
 * a real checkout or a real restart.
 */
import { describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { RELAY_LABEL } from '../../../infra/org-relay/install-plan.ts';
import { deployLogPath, readDeployLog, writeDeployLog } from '../src/deploy-log.ts';
import {
  ALL_RELAYS,
  GITHUB_RELAY_LABEL,
  GIT_RELAY_LABEL,
  type LaunchctlResult,
  ORG_RELAY_LABEL,
  RELAY_AGENTS,
  type RelayRestart,
  launchdWorkingDirectory,
  relayModuleGraph,
  restartChangedRelays,
} from '../src/deploy-relays.ts';
import { type DeployDeps, runDeploy } from '../src/deploy.ts';

const REPO_ROOT = join(import.meta.dir, '..', '..', '..');

function fixtureTree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'deploy-relays-'));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

describe('relayModuleGraph', () => {
  it('follows every relative import from the entry, and only those', () => {
    const root = fixtureTree({
      'src/relay/bin.ts':
        "#!/usr/bin/env bun\nimport { a } from './a.ts';\nimport { b } from './b';\nimport { readFileSync } from 'node:fs';\nconst later = await import('../shared/late.ts');\nexport { a, b, later, readFileSync };\n",
      'src/relay/a.ts': "import { c } from '../shared/c.ts';\nexport const a = c;\n",
      'src/relay/b.ts': 'export const b = 2;\n',
      'src/shared/c.ts': 'export const c = 3;\n',
      'src/shared/late.ts': 'export const late = 4;\n',
      'src/server.ts': "import { a } from './relay/a.ts';\nexport const s = a;\n",
    });
    expect([...relayModuleGraph(root, 'src/relay/bin.ts')].sort()).toEqual([
      'src/relay/a.ts',
      'src/relay/b.ts',
      'src/relay/bin.ts',
      'src/shared/c.ts',
      'src/shared/late.ts',
    ]);
  });

  it('follows a workspace package through its node_modules link, with its manifest', () => {
    const root = fixtureTree({
      'package.json': '{"name":"root","private":true}\n',
      'packages/core/package.json':
        '{"name":"@harborlight/core","exports":{"./names":"./src/names.ts"}}\n',
      'packages/core/src/names.ts': 'export const names = 1;\n',
      'packages/core/src/unused.ts': 'export const unused = 1;\n',
      'packages/server/package.json': '{"name":"@harborlight/server"}\n',
      'packages/server/src/bin.ts':
        "const { names } = require('@harborlight/core/names');\nexport { names };\n",
    });
    mkdirSync(join(root, 'node_modules', '@harborlight'), { recursive: true });
    symlinkSync(join(root, 'packages', 'core'), join(root, 'node_modules', '@harborlight', 'core'));
    expect([...relayModuleGraph(root, 'packages/server/src/bin.ts')].sort()).toEqual([
      'packages/core/package.json',
      'packages/core/src/names.ts',
      'packages/server/package.json',
      'packages/server/src/bin.ts',
    ]);
  });

  it('a package import puts the package files in the graph', () => {
    const root = fixtureTree({
      'bin.ts': "import { x } from 'some-package';\nexport const y = x;\n",
    });
    expect([...relayModuleGraph(root, 'bin.ts')].sort()).toEqual([
      'bin.ts',
      'bun.lock',
      'package.json',
    ]);
  });

  it('throws for an entry that is not there', () => {
    const root = fixtureTree({ 'other.ts': '' });
    expect(() => relayModuleGraph(root, 'bin.ts')).toThrow('does not exist');
  });

  it("reaches each relay's modules outside its own directory in this repo", () => {
    const org = relayModuleGraph(REPO_ROOT, 'packages/server/src/org-relay/relay-bin.ts');
    // PR 1843's change, which a deploy left the relay without.
    expect(org.has('packages/server/src/org-relay/relay-client.ts')).toBe(true);
    expect(org.has('packages/server/src/share/keychain.ts')).toBe(true);
    // Through the workspace package's node_modules link, into its source.
    expect(org.has('packages/core/src/env-names.ts')).toBe(true);
    expect(org.has('packages/server/src/server.ts')).toBe(false);
    const gh = relayModuleGraph(REPO_ROOT, 'packages/server/src/github-relay/relay-bin.ts');
    expect(gh.has('packages/server/src/github-relay/relay.ts')).toBe(true);
    expect(gh.has('packages/server/src/github-hub.ts')).toBe(true);
    expect(gh.has('packages/server/src/org-relay/relay-client.ts')).toBe(false);
    const git = relayModuleGraph(REPO_ROOT, 'packages/server/src/git-relay/relay-bin.ts');
    expect(git.has('packages/server/src/git-relay/jobs.ts')).toBe(true);
    // The judge it shares with the board server.
    expect(git.has('packages/server/src/git-push/run.ts')).toBe(true);
    expect(git.has('packages/server/src/server.ts')).toBe(false);
  });
});

describe('the installers and the deploy name the same agents', () => {
  it('labels', () => {
    expect(RELAY_LABEL).toBe(ORG_RELAY_LABEL);
    expect(RELAY_AGENTS.map((a) => a.label)).toEqual([
      ORG_RELAY_LABEL,
      GITHUB_RELAY_LABEL,
      GIT_RELAY_LABEL,
    ]);
  });
});

const REPO = '/Users/harborlight/Library/Application Support/claude-workspaces/repo';
const ORG_ENTRY = 'packages/server/src/org-relay/relay-bin.ts';
const GH_ENTRY = 'packages/server/src/github-relay/relay-bin.ts';
const GRAPH: Record<string, Set<string>> = {
  [ORG_ENTRY]: new Set([ORG_ENTRY, 'packages/server/src/org-relay/relay-client.ts']),
  [GH_ENTRY]: new Set([GH_ENTRY, 'packages/server/src/github-relay/relay.ts']),
};

/** A launchctl whose `print` answers per label; every call is recorded. */
function fakeLaunchctl(
  loaded: Record<string, string | null>,
  kickstart: LaunchctlResult = { status: 0, stdout: '', stderr: '' },
) {
  const calls: string[][] = [];
  const run = (args: string[]): LaunchctlResult => {
    calls.push(args);
    const label = (args.at(-1) ?? '').split('/').pop() ?? '';
    if (args[0] === 'print') {
      const wd = loaded[label];
      return wd === undefined || wd === null
        ? { status: 113, stdout: '', stderr: 'Could not find service' }
        : { status: 0, stdout: `${label} = {\n\tworking directory = ${wd}\n}\n`, stderr: '' };
    }
    return kickstart;
  };
  return { run, calls };
}

const bothLoaded = { [ORG_RELAY_LABEL]: REPO, [GITHUB_RELAY_LABEL]: REPO };

describe('restartChangedRelays', () => {
  const restart = (
    l: ReturnType<typeof fakeLaunchctl>,
    paths: string[] | typeof ALL_RELAYS,
    graph = GRAPH,
  ) =>
    restartChangedRelays(
      { repoRoot: REPO, uid: 501, launchctl: l.run, graph: (e) => graph[e] ?? new Set() },
      paths,
    );
  const kicks = (l: ReturnType<typeof fakeLaunchctl>) =>
    l.calls.filter((c) => c[0] === 'kickstart');

  it('restarts only the relay whose code changed', () => {
    const l = fakeLaunchctl(bothLoaded);
    const rows = restart(l, ['packages/server/src/org-relay/relay-client.ts', 'docs/x.md']);
    expect(kicks(l)).toEqual([['kickstart', '-k', `gui/501/${ORG_RELAY_LABEL}`]]);
    expect(rows).toEqual([
      {
        id: 'org-relay',
        label: ORG_RELAY_LABEL,
        state: 'restarted',
        changed: ['packages/server/src/org-relay/relay-client.ts'],
      },
      { id: 'github-relay', label: GITHUB_RELAY_LABEL, state: 'unchanged' },
      { id: 'git-relay', label: GIT_RELAY_LABEL, state: 'not-installed' },
    ]);
  });

  it('leaves a relay that is not loaded alone', () => {
    const l = fakeLaunchctl({ [ORG_RELAY_LABEL]: REPO });
    const rows = restart(l, ['packages/server/src/github-relay/relay.ts']);
    expect(kicks(l)).toEqual([]);
    expect(rows.map((r) => r.state)).toEqual(['unchanged', 'not-installed', 'not-installed']);
  });

  it('leaves a relay loaded from another checkout alone', () => {
    const l = fakeLaunchctl({ ...bothLoaded, [ORG_RELAY_LABEL]: '/Volumes/Data/riverbend' });
    const rows = restart(l, ['packages/server/src/org-relay/relay-client.ts']);
    expect(kicks(l)).toEqual([]);
    expect(rows[0]).toMatchObject({
      state: 'other-checkout',
      detail: 'runs from /Volumes/Data/riverbend',
    });
  });

  it('reports a failed kickstart', () => {
    const l = fakeLaunchctl(bothLoaded, { status: 5, stdout: '', stderr: 'Boot-out failed\n' });
    const rows = restart(l, ['packages/server/src/github-relay/relay.ts']);
    expect(rows[1]).toMatchObject({ state: 'restart-failed', detail: 'Boot-out failed' });
  });

  it('restarts anyway when the imports cannot be walked', () => {
    const l = fakeLaunchctl(bothLoaded);
    const rows = restartChangedRelays(
      {
        repoRoot: REPO,
        uid: 501,
        launchctl: l.run,
        graph: () => {
          throw new Error('entry missing');
        },
      },
      ['README.md'],
    );
    expect(kicks(l)).toHaveLength(2);
    expect(rows[0]?.state).toBe('restarted');
    expect(rows[0]?.detail).toContain('entry missing');
  });

  it('restarts every loaded relay when nothing was pulled', () => {
    const l = fakeLaunchctl({ [GITHUB_RELAY_LABEL]: REPO });
    const rows = restart(l, ALL_RELAYS);
    expect(kicks(l)).toEqual([['kickstart', '-k', `gui/501/${GITHUB_RELAY_LABEL}`]]);
    expect(rows.map((r) => r.state)).toEqual(['not-installed', 'restarted', 'not-installed']);
  });

  it('reads the working directory launchctl prints', () => {
    expect(launchdWorkingDirectory('x = {\n\tworking directory = /a b/c\n}')).toBe('/a b/c');
    expect(launchdWorkingDirectory('x = {\n}')).toBeNull();
  });
});

// --- the deploy -------------------------------------------------------------

const MERGE = 'merge --ff-only @{u}';
function behindGit(incoming: string[]) {
  const calls: string[] = [];
  const script: Record<string, string> = {
    'rev-parse --symbolic-full-name @{u}': 'refs/remotes/origin/main\n',
    'fetch --quiet origin +refs/heads/main:refs/remotes/origin/main': '',
    'rev-list --left-right --count HEAD...@{u}': '0\t2\n',
    'status --porcelain -z --untracked-files=no': '',
    'diff --name-only -z HEAD @{u}': incoming.map((p) => `${p}\0`).join(''),
    [MERGE]: '',
  };
  return {
    calls,
    run: (args: string[]) => {
      const key = args.join(' ');
      calls.push(key);
      return key in script
        ? { ok: true, stdout: script[key] as string }
        : { ok: false, stdout: '' };
    },
  };
}

function deployDeps(git: ReturnType<typeof behindGit>, over: Partial<DeployDeps>): DeployDeps {
  return {
    git: git.run,
    readSource: () => ({ sourceRef: git.calls.includes(MERGE) ? 'bbbbbbb' : 'aaaaaaa' }),
    busyDocs: () => [],
    install: () => ({ ok: true }),
    wait: async () => {},
    restart: () => {},
    now: () => 1_700_000_000_000,
    ...over,
  };
}

describe('runDeploy and the relays', () => {
  const RELAY_FILE = 'packages/server/src/org-relay/relay-client.ts';

  it('hands the relays the pulled paths before the server restarts, and records them', async () => {
    const order: string[] = [];
    let asked: readonly string[] | 'all' = [];
    const rows: RelayRestart[] = [
      { id: 'org-relay', label: ORG_RELAY_LABEL, state: 'restarted', changed: [RELAY_FILE] },
      { id: 'github-relay', label: GITHUB_RELAY_LABEL, state: 'not-installed' },
    ];
    const git = behindGit([RELAY_FILE, 'docs/a.md']);
    const res = await runDeploy(
      deployDeps(git, {
        relays: (paths) => {
          asked = paths;
          order.push('relays');
          return rows;
        },
        restart: () => order.push('server'),
      }),
    );
    expect(res.status).toBe('deployed');
    expect(order).toEqual(['relays', 'server']);
    expect(asked).toEqual([RELAY_FILE, 'docs/a.md']);
    expect(res.relays).toEqual(rows);
    expect(res.message).toContain('org-relay restarted');
    expect(res.message).not.toContain('github-relay');

    // The record GET /api/deploy reads carries them through the restart.
    const dir = mkdtempSync(join(tmpdir(), 'deploy-relays-log-'));
    writeDeployLog(deployLogPath(dir), res);
    expect(readDeployLog(deployLogPath(dir))?.relays).toEqual(rows);
  });

  it('touches no relay when nothing is pulled or the install fails', async () => {
    let calls = 0;
    const relays = () => {
      calls++;
      return [];
    };
    const upToDate = behindGit([]);
    const script = upToDate.run;
    const res = await runDeploy(
      deployDeps(upToDate, {
        git: (args) =>
          args.join(' ') === 'rev-list --left-right --count HEAD...@{u}'
            ? { ok: true, stdout: '0\t0\n' }
            : script(args),
        relays,
      }),
    );
    expect(res.status).toBe('up-to-date');
    const failed = await runDeploy(
      deployDeps(behindGit([RELAY_FILE]), { relays, install: () => ({ ok: false, detail: 'x' }) }),
    );
    expect(failed.status).toBe('install-failed');
    expect(calls).toBe(0);
    expect(failed.relays).toBeUndefined();
  });

  it('a deploy that pulled nothing restarts every loaded relay', async () => {
    let asked: unknown = null;
    const git = behindGit([]);
    const script = git.run;
    const res = await runDeploy(
      deployDeps(git, {
        git: (args) =>
          args.join(' ') === 'rev-list --left-right --count HEAD...@{u}'
            ? { ok: true, stdout: '0\t0\n' }
            : script(args),
        readServed: () => 'older',
        relays: (paths) => {
          asked = paths;
          return [{ id: 'org-relay', label: ORG_RELAY_LABEL, state: 'restarted' }];
        },
      }),
    );
    expect(res.status).toBe('restarted');
    expect(asked).toBe(ALL_RELAYS);
    expect(res.relays?.map((r) => r.state)).toEqual(['restarted']);
  });

  it('a deploy restarts the relay the import graph of this repo says changed', async () => {
    const l = fakeLaunchctl({ [ORG_RELAY_LABEL]: REPO_ROOT, [GITHUB_RELAY_LABEL]: REPO_ROOT });
    const res = await runDeploy(
      deployDeps(behindGit(['packages/server/src/github-relay/relay.ts']), {
        relays: (paths) =>
          restartChangedRelays({ repoRoot: REPO_ROOT, uid: 501, launchctl: l.run }, paths),
      }),
    );
    expect(res.relays?.map((r) => r.state)).toEqual(['unchanged', 'restarted', 'not-installed']);
    expect(l.calls.filter((c) => c[0] === 'kickstart')).toEqual([
      ['kickstart', '-k', `gui/501/${GITHUB_RELAY_LABEL}`],
    ]);
  });
});
