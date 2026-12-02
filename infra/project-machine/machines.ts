#!/usr/bin/env bun
/**
 * The project machines, read from the committed `machines.json`. Machines
 * install signed releases themselves (`release-cli.ts`); `fly.yml` runs this
 * to update each one's image, one job per project, each in its own GitHub
 * Environment holding a token for that project's app alone (`ci-tokens.ts`).
 *
 *   { "machines": [ { "project": "<name>", "tunnel": "named",
 *                     "memory": 2048, "leadBoard": "<board id>",
 *                     "pushRepos": ["<owner>/<name>"] } ] }
 *
 * Only `project` is required, and it may not be a name `reserved-names.ts`
 * lists; `tunnel` defaults to named. `pushRepos` are the
 * repos the project's server pushes to, one write deploy key each: they are
 * read from this file and nowhere else, so only a merged change decides which
 * repos get a key that writes. Two projects may list one repo only when both
 * also name it in `sharePushRepos`.
 *
 * `seedBoard` names a board the project's server starts with, letting in
 * the collaborators the Keychain's `cw-test-collaborator-email` lists
 * (`settings.ts`, `packages/server/src/seed-board.ts`): the test servers'.
 * With `seedOwnerOnly: true` it lets in nobody but the owner, which gives a
 * new project a board for its lead with no sign-in and no collaborator; the
 * server logs the board's id at boot (`seed board <id>: created`).
 *
 * `leadToken` pins the label of the listed Claude token the project's lead
 * signs in with (`token-list.ts`); a deploy takes a listed token only where
 * this file pins it, so which org uses which sign-in is written down and
 * merged (wall-off review H2). Several projects may pin one label: Bryan
 * chose shared tokens, and a lead moves orgs between them to spread usage
 * (2026-11-24). `remoteControl: true` allows the lead's Remote
 * Control, which the daily wall report otherwise fails. Nothing here is a
 * secret: the app is `cw-<project>` (`deploy-plan.ts`), and every credential
 * comes from the Keychain, or from the environment with CW_SECRETS_FROM_ENV=1.
 *
 *   bun infra/project-machine/machines.ts deploy [--project <name>] [--ref <commit>]
 *       [--dry-run] [--no-terraform-outputs] [-- <provisioning flags>]
 *   bun infra/project-machine/machines.ts matrix
 *
 * `deploy` runs `machine:deploy` for each machine in order (or the one
 * `--project` names) and stops at the first failure. A machine not yet made
 * is refused there, before any change, outside fly-provision.yml. After `--`,
 * fly-provision.yml passes `--refresh-push-keys` and `--refresh-tunnel-token`
 * through (`provisionFlags`); nothing else, and never a repo. `--no-terraform-outputs` is CI's:
 * its jobs hold no key to the state (`deploy.ts`). `matrix` prints
 * `matrix=<JSON list of projects>`, the line fly.yml appends to
 * `$GITHUB_OUTPUT`.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRepoName } from '../../packages/server/src/git-push/policy.ts';
import { MAX_PUSH_REPOS } from '../../packages/server/src/provisioning/push-keys.ts';
import { PROJECT_NAME, SEED_BOARD_NAME } from './deploy-plan.ts';
import { TOKEN_LABEL } from './lead-usage.ts';
import { reservedProject } from './reserved-names.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
export const MACHINES_FILE = join(HERE, 'machines.json');

export interface Machine {
  project: string;
  tunnel: 'named' | 'quick';
  memory?: number;
  leadBoard?: string;
  /** The repos the server pushes to, each with its own write deploy key. */
  pushRepos?: string[];
  /** Push repos this project agrees to share with another that lists them too. */
  sharePushRepos?: string[];
  /** The listed Claude token's label this project's lead signs in with. */
  leadToken?: string;
  /** The lead may run with Remote Control (`CW_LEAD_REMOTE_CONTROL`). */
  remoteControl?: boolean;
  /** The board the server starts with, its collaborators from the Keychain. */
  seedBoard?: string;
  /** The seed board lets in nobody but the owner. */
  seedOwnerOnly?: boolean;
}

const flag = (project: string, m: Record<string, unknown>, name: string) => {
  const v = m[name];
  if (v !== undefined && typeof v !== 'boolean')
    throw new Error(`${project}: ${name} is true or false`);
  return v === undefined ? {} : { [name]: v };
};

function checkPushRepos(project: string, raw: unknown): string[] {
  const ok =
    Array.isArray(raw) &&
    raw.length > 0 &&
    raw.length <= MAX_PUSH_REPOS &&
    raw.every((r) => typeof r === 'string' && isRepoName(r)) &&
    new Set(raw).size === raw.length;
  if (!ok)
    throw new Error(
      `${project}: pushRepos is a list of 1-${MAX_PUSH_REPOS} distinct owner/name repos`,
    );
  return [...(raw as string[])];
}

function checkShares(project: string, raw: unknown, push: readonly string[]): string[] {
  if (!Array.isArray(raw) || !raw.every((r) => typeof r === 'string' && push.includes(r)))
    throw new Error(`${project}: sharePushRepos lists only repos in its own pushRepos`);
  return [...new Set(raw as string[])];
}

/**
 * A push repo two projects list gives two orgs a key that writes to it, so
 * it is refused unless every project that lists it also declares the share
 * (wall L3). The daily wall checks the machines against it
 * (`wall-push-overlap.ts`).
 */
function refuseUndeclaredShares(machines: readonly Machine[]): void {
  const by = new Map<string, Machine[]>();
  for (const m of machines) for (const r of m.pushRepos ?? []) by.set(r, [...(by.get(r) ?? []), m]);
  for (const [repo, ms] of by) {
    if (ms.length < 2 || ms.every((m) => m.sharePushRepos?.includes(repo))) continue;
    throw new Error(
      `${repo} is a push repo of ${ms.map((m) => m.project).join(' and ')}: each must list it in sharePushRepos to share it`,
    );
  }
}

/** The list, checked. Throws naming the entry, so a bad commit fails before any deploy. */
export function parseMachines(raw: string): Machine[] {
  const list = (JSON.parse(raw) as { machines?: unknown }).machines;
  if (!Array.isArray(list)) throw new Error('machines.json has no "machines" list');
  const seen = new Set<string>();
  const machines = list.map((m: Record<string, unknown>, i): Machine => {
    const project = m?.project;
    if (typeof project !== 'string' || !PROJECT_NAME.test(project)) {
      throw new Error(`machines.json entry ${i} has no valid project`);
    }
    const reserved = reservedProject(project);
    if (reserved) throw new Error(`machines.json entry ${i}: ${reserved}`);
    if (seen.has(project)) throw new Error(`machines.json lists ${project} twice`);
    seen.add(project);
    const tunnel = m.tunnel ?? 'named';
    if (tunnel !== 'named' && tunnel !== 'quick')
      throw new Error(`${project}: tunnel is named or quick`);
    if (m.memory !== undefined && !(Number.isInteger(m.memory) && (m.memory as number) > 0)) {
      throw new Error(`${project}: memory is a whole number of MB`);
    }
    if (m.leadBoard !== undefined && typeof m.leadBoard !== 'string') {
      throw new Error(`${project}: leadBoard is a board id`);
    }
    if (
      m.leadToken !== undefined &&
      (typeof m.leadToken !== 'string' || !TOKEN_LABEL.test(m.leadToken))
    ) {
      throw new Error(`${project}: leadToken is a token list label`);
    }
    if (
      m.seedBoard !== undefined &&
      (typeof m.seedBoard !== 'string' || !SEED_BOARD_NAME.test(m.seedBoard))
    ) {
      throw new Error(`${project}: seedBoard is a board name of 1-120 printable characters`);
    }
    if (m.seedOwnerOnly !== undefined && m.seedBoard === undefined)
      throw new Error(`${project}: seedOwnerOnly needs a seedBoard`);
    const pushRepos = m.pushRepos !== undefined ? checkPushRepos(project, m.pushRepos) : undefined;
    return {
      project,
      tunnel,
      ...(m.memory !== undefined ? { memory: m.memory as number } : {}),
      ...(m.leadBoard !== undefined ? { leadBoard: m.leadBoard as string } : {}),
      ...(pushRepos ? { pushRepos } : {}),
      ...(m.sharePushRepos !== undefined
        ? { sharePushRepos: checkShares(project, m.sharePushRepos, pushRepos ?? []) }
        : {}),
      ...(m.leadToken !== undefined ? { leadToken: m.leadToken as string } : {}),
      ...flag(project, m, 'remoteControl'),
      ...(m.seedBoard !== undefined ? { seedBoard: m.seedBoard as string } : {}),
      ...flag(project, m, 'seedOwnerOnly'),
    };
  });
  refuseUndeclaredShares(machines);
  return machines;
}

/** The committed list. */
export const readMachines = (): Machine[] => parseMachines(readFileSync(MACHINES_FILE, 'utf8'));

/** The `machine:deploy` arguments for one machine. */
export function deployArgs(m: Machine, ref: string, dryRun: boolean, noOutputs = false): string[] {
  return [
    '--project',
    m.project,
    '--tunnel',
    m.tunnel,
    '--ref',
    ref,
    ...(m.memory !== undefined ? ['--memory', String(m.memory)] : []),
    ...(m.leadBoard !== undefined ? ['--lead-board', m.leadBoard] : []),
    ...(m.pushRepos ?? []).flatMap((r) => ['--push-repo', r]),
    ...(m.seedBoard !== undefined ? ['--seed-board', m.seedBoard] : []),
    ...(m.seedOwnerOnly ? ['--seed-owner-only'] : []),
    ...(dryRun ? ['--dry-run'] : []),
    ...(noOutputs ? ['--no-terraform-outputs'] : []),
  ];
}

/**
 * `machine:deploy`'s arguments with a listed project's entry filled in. A
 * run by hand that left out `--seed-board` used to take the seed board's
 * settings away, and one without `--tunnel` came up on a quick tunnel. So a
 * flag the entry sets is added when it is missing, and a value that differs
 * from the entry is refused: machines.json is what a merge decided. An
 * unlisted project's arguments are returned unchanged.
 */
export function listedArgs(
  args: readonly string[],
  machines: readonly Machine[],
): { args: string[]; added: string[] } {
  const i = args.indexOf('--project');
  const m = i >= 0 ? machines.find((x) => x.project === args[i + 1]) : undefined;
  if (!m) return { args: [...args], added: [] };
  const out = [...args];
  const added: string[] = [];
  const refuse = (entry: string) => {
    throw new Error(
      `machines.json lists ${m.project} with ${entry}: change machines.json, or run machines.ts deploy --project ${m.project}`,
    );
  };
  const scalar: [string, string | undefined][] = [
    ['--tunnel', m.tunnel],
    ['--memory', m.memory !== undefined ? String(m.memory) : undefined],
    ['--lead-board', m.leadBoard],
    ['--seed-board', m.seedBoard],
  ];
  for (const [name, want] of scalar) {
    const at = args.indexOf(name);
    if (at < 0) {
      if (want !== undefined) {
        out.push(name, want);
        added.push(`${name} ${want}`);
      }
    } else if (args[at + 1] !== want) refuse(want === undefined ? `no ${name}` : `${name} ${want}`);
  }
  const ownerOnly = args.includes('--seed-owner-only');
  if (m.seedOwnerOnly && !ownerOnly) {
    out.push('--seed-owner-only');
    added.push('--seed-owner-only');
  } else if (ownerOnly && !m.seedOwnerOnly) refuse('no --seed-owner-only');
  const given = args.flatMap((a, j) => (a === '--push-repo' ? [args[j + 1] ?? ''] : []));
  const want = m.pushRepos ?? [];
  if (given.length === 0) {
    for (const r of want) {
      out.push('--push-repo', r);
      added.push(`--push-repo ${r}`);
    }
  } else if (
    new Set(given).size !== given.length ||
    given.length !== want.length ||
    !given.every((r) => want.includes(r))
  ) {
    refuse(want.length > 0 ? `--push-repo ${want.join(' --push-repo ')}` : 'no --push-repo');
  }
  return { args: out, added };
}

const PASSED = new Set(['--refresh-push-keys', '--refresh-tunnel-token']);

/** The flags after `--` that pass through to `machine:deploy`. Throws on any other. */
export function provisionFlags(args: readonly string[]): string[] {
  const at = args.indexOf('--');
  if (at < 0) return [];
  const rest = args.slice(at + 1);
  const out: string[] = [];
  for (const a of rest) {
    if (PASSED.has(a)) out.push(a);
    else throw new Error(`${a || 'an empty argument'} is not a provisioning flag`);
  }
  return out;
}

/** fly.yml's job matrix: every project, in the file's order. */
export const matrixLine = (machines: readonly Machine[]): string =>
  `matrix=${JSON.stringify(machines.map((m) => m.project))}`;

/** The machines one run deploys: all, or the one `--project` names. */
export function selected(machines: Machine[], project: string | undefined): Machine[] {
  if (project === undefined) return machines;
  const one = machines.filter((m) => m.project === project);
  if (one.length === 0) throw new Error(`machines.json lists no project ${project}`);
  return one;
}

if (import.meta.main) {
  const allArgs = process.argv.slice(2);
  const cut = allArgs.indexOf('--');
  const args = cut < 0 ? allArgs : allArgs.slice(0, cut);
  const extra = provisionFlags(allArgs);
  const usage =
    'usage: bun infra/project-machine/machines.ts deploy [--project <name>] [--ref <commit>] [--dry-run] [--no-terraform-outputs] [-- --refresh-push-keys --refresh-tunnel-token] | matrix';
  const all = parseMachines(readFileSync(MACHINES_FILE, 'utf8'));
  if (args[0] === 'matrix') {
    console.log(matrixLine(all));
    process.exit(0);
  }
  if (args[0] !== 'deploy') {
    console.error(usage);
    process.exit(2);
  }
  const value = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const ref = value('--ref') ?? 'HEAD';
  const machines = selected(all, value('--project'));
  if (machines.length === 0) console.log('[machines] machines.json lists no project machine');
  for (const m of machines) {
    console.log(`[machines] ${m.project}`);
    const r = spawnSync(
      process.execPath,
      [
        join(HERE, 'deploy.ts'),
        ...deployArgs(m, ref, args.includes('--dry-run'), args.includes('--no-terraform-outputs')),
        ...extra,
      ],
      { stdio: 'inherit' },
    );
    if (r.status !== 0) {
      console.error(`[machines] ${m.project} failed; the machines after it were not deployed`);
      process.exit(1);
    }
  }
}
