#!/usr/bin/env bun
/**
 * Deploy the project machines in the private list (`machine-list.ts` says
 * what it holds and where it is read from). Machines install signed releases
 * themselves (`release-cli.ts`); `fly.yml` runs this to update each one's
 * image, one job per machine, each in its own GitHub Environment holding a
 * token for that project's app alone (`ci-tokens.ts`).
 *
 *   bun infra/project-machine/machines.ts deploy [--project <name> | --number <n>]
 *       [--ref <commit>] [--dry-run] [--no-terraform-outputs] [-- <provisioning flags>]
 *   bun infra/project-machine/machines.ts matrix
 *
 * `deploy` runs `machine:deploy` for each machine in order (or the one named)
 * and stops at the first failure. CI names a machine by `--number`, because
 * a job's name, its environment and its inputs are public. A machine not yet
 * made is refused there, before any change, outside fly-provision.yml. After
 * `--`, fly-provision.yml passes `--refresh-push-keys` and
 * `--refresh-tunnel-token` through (`provisionFlags`); nothing else, and never
 * a repo. `--no-terraform-outputs` is CI's: its jobs hold no key to the state
 * (`deploy.ts`). `matrix` prints `matrix=<JSON list of numbers>`, the line
 * fly.yml appends to `$GITHUB_OUTPUT`: GitHub drops a job output that holds a
 * masked name, and prints one that does not.
 */
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Machine, type NumberedMachine, readMachines } from './machine-list.ts';

export {
  type Machine,
  type NumberedMachine,
  parseMachines,
  readMachines,
} from './machine-list.ts';

const HERE = dirname(fileURLToPath(import.meta.url));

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
 * from the entry is refused: the list is what was decided. An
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

/** fly.yml's job matrix: every machine's number, in the list's order. */
export const matrixLine = (machines: readonly NumberedMachine[]): string =>
  `matrix=${JSON.stringify(machines.map((m) => m.number))}`;

/** The machines one run deploys: all, or the one `--project` or `--number` names. */
export function selected<M extends Machine>(
  machines: M[],
  want: { project?: string; number?: string },
): M[] {
  const { project, number } = want;
  if (project !== undefined && number !== undefined)
    throw new Error('name a machine by --project or by --number, not both');
  if (number !== undefined) {
    if (!/^[1-9]\d{0,8}$/.test(number)) throw new Error('--number takes a machine number');
    const one = machines.filter((m) => m.number === Number(number));
    if (one.length === 0) throw new Error(`machines.json lists no machine ${number}`);
    return one;
  }
  if (project === undefined) return machines;
  const one = machines.filter((m) => m.project === project);
  if (one.length === 0) throw new Error(`machines.json lists no project ${project}`);
  return one;
}

const USAGE =
  'usage: bun infra/project-machine/machines.ts deploy [--project <name> | --number <n>] [--ref <commit>] [--dry-run] [--no-terraform-outputs] [-- --refresh-push-keys --refresh-tunnel-token] | matrix';

/** Exit code: 0 done, 1 a machine failed, 2 bad usage. Throws on a bad list. */
function main(allArgs: string[]): number {
  const cut = allArgs.indexOf('--');
  const args = cut < 0 ? allArgs : allArgs.slice(0, cut);
  const extra = provisionFlags(allArgs);
  if (args[0] !== 'matrix' && args[0] !== 'deploy') {
    console.error(USAGE);
    return 2;
  }
  const all = readMachines();
  if (args[0] === 'matrix') {
    console.log(matrixLine(all));
    return 0;
  }
  // A flag with no value is refused: read as absent, it would deploy them all.
  const value = (name: string) => {
    const i = args.indexOf(name);
    if (i < 0) return undefined;
    const v = args[i + 1];
    if (!v) throw new Error(`${name} needs a value`);
    return v;
  };
  const ref = value('--ref') ?? 'HEAD';
  const project = value('--project');
  const number = value('--number');
  const machines = selected(all, {
    ...(project === undefined ? {} : { project }),
    ...(number === undefined ? {} : { number }),
  });
  for (const m of machines) {
    console.log(`[machines] machine ${m.number}`);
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
      console.error(
        `[machines] machine ${m.number} failed; the machines after it were not deployed`,
      );
      return 1;
    }
  }
  return 0;
}

if (import.meta.main) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (e) {
    console.error(`[machines] FAILED: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
