/**
 * The relays a deploy restarts beside the server.
 *
 * Two long-running processes run from prod's checkout under their own
 * LaunchAgents: the org relay (`org-relay/relay-bin.ts`, installed by
 * `bun run relay:install`) and the GitHub relay (`github-relay/relay-bin.ts`,
 * installed by `bun run github-relay:install`). A deploy that pulled new code
 * for either and restarted only the server left the relay running its old
 * code until somebody ran `launchctl kickstart -k` by hand, which is what
 * happened after PR 1843 changed `org-relay/relay-client.ts`.
 *
 * **Which files a relay runs is read off its module graph**, walked from its
 * `relay-bin.ts` over every relative import in the deployed tree. A path
 * prefix list would be shorter and wrong the day a relay imports a module
 * outside its directory (both already do: `share/keychain.ts`,
 * `github-hub.ts`, `@claude-workspaces/core`). A workspace package import is
 * followed into its source; any other package import puts `bun.lock` and
 * `package.json` in the graph, since a dependency change reaches the relay
 * through them. The walk reads the tree AFTER the pull: a change that
 * alters the graph's shape edits an importer that is in the new graph.
 *
 * A relay that is not loaded is left alone and reported `not-installed`; one
 * loaded from another checkout (its `working directory` is not the deploy
 * source) is `other-checkout`, because this deploy did not change what it
 * runs. A walk that throws restarts the relay anyway: a restart nobody needed
 * costs a few seconds, a stale relay costs a message nobody receives.
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, extname, relative, resolve, sep } from 'node:path';

export interface RelayAgent {
  id: 'org-relay' | 'github-relay';
  /** Its LaunchAgent's label. */
  label: string;
  /** Its entry point, relative to the checkout. */
  entry: string;
}

export const ORG_RELAY_LABEL = 'com.fryanpan.claude-workspaces-relay';
export const GITHUB_RELAY_LABEL = 'com.fryanpan.claude-workspaces-github-relay';

export const RELAY_AGENTS: readonly RelayAgent[] = [
  {
    id: 'org-relay',
    label: ORG_RELAY_LABEL,
    entry: 'packages/server/src/org-relay/relay-bin.ts',
  },
  {
    id: 'github-relay',
    label: GITHUB_RELAY_LABEL,
    entry: 'packages/server/src/github-relay/relay-bin.ts',
  },
];

export type RelayRestartState =
  /** The range changed a file it runs, and `kickstart -k` succeeded. */
  | 'restarted'
  /** Loaded, and the range changed nothing it runs. Left running. */
  | 'unchanged'
  /** No LaunchAgent with its label is loaded. */
  | 'not-installed'
  /** Loaded from a checkout that is not the deploy source. */
  | 'other-checkout'
  | 'restart-failed';

export interface RelayRestart {
  id: RelayAgent['id'];
  label: string;
  state: RelayRestartState;
  /** Up to five changed paths that put it in the restart. */
  changed?: string[];
  detail?: string;
}

export interface LaunchctlResult {
  status: number;
  stdout: string;
  stderr: string;
}
export type Launchctl = (args: string[]) => LaunchctlResult;

const SOURCE_EXT = ['.ts', '.tsx', '.mts', '.js', '.mjs'];
const BUILTINS = new Set(builtinModules);
/** Where a dependency change reaches a relay. */
const PACKAGE_FILES = ['bun.lock', 'package.json'];

function isBuiltin(spec: string): boolean {
  return (
    spec.startsWith('node:') ||
    spec === 'bun' ||
    spec.startsWith('bun:') ||
    BUILTINS.has(spec.split('/')[0] ?? spec)
  );
}

function resolveRelative(fromFile: string, spec: string): string | null {
  const base = resolve(dirname(fromFile), spec);
  for (const candidate of [base, ...SOURCE_EXT.map((e) => base + e), `${base}${sep}index.ts`]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

function resolveBare(fromFile: string, spec: string): string | null {
  try {
    return realpathSync(Bun.resolveSync(spec, dirname(fromFile)));
  } catch {
    return null;
  }
}

/**
 * Every repo-relative file the entry point loads at run time: itself, each
 * relative import reachable from it, and the package files when any of them
 * imports a package.
 */
export function relayModuleGraph(repoRoot: string, entry: string): Set<string> {
  const root = realpathSync(resolve(repoRoot));
  const start = resolve(root, entry);
  if (!existsSync(start)) throw new Error(`${entry} does not exist in ${root}`);
  const seen = new Set<string>();
  const queue = [start];
  let usesPackages = false;
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    const ext = extname(file);
    if (!SOURCE_EXT.includes(ext)) continue;
    const loader = ext === '.tsx' ? 'tsx' : ext === '.ts' || ext === '.mts' ? 'ts' : 'js';
    // The scanner refuses a shebang line, and both entry points start with one.
    const text = readFileSync(file, 'utf8').replace(/^#!.*/, '');
    const imports = new Bun.Transpiler({ loader }).scanImports(text);
    for (const { path: spec } of imports) {
      if (spec.startsWith('.') || spec.startsWith('/')) {
        const hit = resolveRelative(file, spec);
        if (hit?.startsWith(root + sep)) queue.push(hit);
      } else if (!isBuiltin(spec)) {
        // A workspace package (`@claude-workspaces/core/…`) is this repo's
        // own source behind a node_modules symlink: follow it. Anything that
        // resolves into node_modules, or not at all, is a dependency.
        const hit = resolveBare(file, spec);
        if (hit?.startsWith(root + sep) && !hit.includes(`${sep}node_modules${sep}`)) {
          queue.push(hit);
        } else {
          usesPackages = true;
        }
      }
    }
  }
  const out = new Set([...seen].map((f) => relative(root, f).split(sep).join('/')));
  if (usesPackages) for (const f of PACKAGE_FILES) out.add(f);
  return out;
}

/** `working directory = …` from `launchctl print`, when it names one. */
export function launchdWorkingDirectory(printed: string): string | null {
  return /^\s*working directory = (.+?)\s*$/m.exec(printed)?.[1] ?? null;
}

const oneLine = (s: string) => s.trim().split('\n').pop()?.slice(0, 200) ?? '';

export interface RelayRestartDeps {
  repoRoot: string;
  uid: number;
  launchctl: Launchctl;
  /** The module graph of one entry point; `relayModuleGraph` unless a test says otherwise. */
  graph?: (entry: string) => Set<string>;
  agents?: readonly RelayAgent[];
}

/**
 * Restart each loaded relay the changed paths reach. Never throws: the
 * server's own restart must not depend on a relay's.
 */
export function restartChangedRelays(
  deps: RelayRestartDeps,
  changedPaths: readonly string[],
): RelayRestart[] {
  const graph = deps.graph ?? ((entry: string) => relayModuleGraph(deps.repoRoot, entry));
  const domain = `gui/${deps.uid}`;
  return (deps.agents ?? RELAY_AGENTS).map((agent): RelayRestart => {
    const row = { id: agent.id, label: agent.label };
    let printed: LaunchctlResult;
    try {
      printed = deps.launchctl(['print', `${domain}/${agent.label}`]);
    } catch (e) {
      return { ...row, state: 'restart-failed', detail: `launchctl print: ${String(e)}` };
    }
    if (printed.status !== 0) return { ...row, state: 'not-installed' };
    const wd = launchdWorkingDirectory(printed.stdout);
    if (wd !== null && resolve(wd) !== resolve(deps.repoRoot)) {
      return { ...row, state: 'other-checkout', detail: `runs from ${wd}` };
    }
    let changed: string[];
    let detail: string | undefined;
    try {
      const files = graph(agent.entry);
      changed = changedPaths.filter((p) => files.has(p));
    } catch (e) {
      changed = [];
      detail = `could not walk its imports, so restarted anyway: ${(e as Error).message}`;
    }
    if (changed.length === 0 && detail === undefined) return { ...row, state: 'unchanged' };
    let kicked: LaunchctlResult;
    try {
      kicked = deps.launchctl(['kickstart', '-k', `${domain}/${agent.label}`]);
    } catch (e) {
      kicked = { status: 1, stdout: '', stderr: String(e) };
    }
    const trigger = changed.length > 0 ? { changed: changed.slice(0, 5) } : {};
    if (kicked.status !== 0) {
      return {
        ...row,
        state: 'restart-failed',
        ...trigger,
        detail: oneLine(kicked.stderr) || `exit ${kicked.status}`,
      };
    }
    return { ...row, state: 'restarted', ...trigger, ...(detail ? { detail } : {}) };
  });
}

/** The real `launchctl`. */
export const spawnLaunchctl: Launchctl = (args) => {
  const r = Bun.spawnSync(['launchctl', ...args], { stdout: 'pipe', stderr: 'pipe' });
  return { status: r.exitCode ?? 1, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
};

/** One clause for the deploy's message: the relays that are installed, and what happened to each. */
export function relaySummary(rows: readonly RelayRestart[]): string {
  const shown = rows.filter((r) => r.state !== 'not-installed');
  return shown.length === 0 ? '' : `; ${shown.map((r) => `${r.id} ${r.state}`).join(', ')}`;
}
