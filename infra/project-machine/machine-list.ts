/**
 * The project machines: what a valid list is, and where it is read from.
 *
 * The list names Bryan's projects and this repo is public, so the list is
 * never committed. It is one JSON file in prod's own folder on the Mac
 * (`machinesFile`), the same file for every checkout, and CI gets it as the
 * repository secret CW_PROJECT_MACHINES. `bun run machine:projects`
 * (`machine-projects.ts`) writes both; `machines.example.json` beside this
 * file shows the shape with invented names.
 *
 *   { "nextNumber": 3,
 *     "machines": [ { "number": 1, "project": "<name>", "tunnel": "named",
 *                     "memory": 2048, "leadBoard": "<board id>",
 *                     "pushRepos": ["<owner>/<name>"] } ],
 *     "retired": [ { "number": 2, "project": "<name>" } ] }
 *
 * `number` is the machine's public name: its GitHub Environment is
 * `fly-p<number>` and its deploy job is `deploy (<number>)`. A number belongs
 * to one project for good, so a retired project keeps its own, and every
 * number below `nextNumber` must be accounted for: a list that lost an entry
 * is refused instead of quietly deploying one machine fewer.
 *
 * Only `number` and `project` are required, and `project` may not be a name
 * `reserved-names.ts` lists; `tunnel` defaults to named. `pushRepos` are the
 * repos the project's server pushes to, one write deploy key each, read from
 * this list and nowhere else, never from a workflow input. Two projects may
 * list one repo only when both also name it in `sharePushRepos`.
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
 * this list pins it, so which org uses which sign-in is written down
 * (wall-off review H2). Several projects may pin one label: Bryan chose
 * shared tokens, and a lead moves orgs between them to spread usage
 * (2026-11-24). `remoteControl: true` allows the lead's Remote Control, which
 * the daily wall report otherwise fails. Nothing here is a credential: each
 * comes from the Keychain, or from the environment with CW_SECRETS_FROM_ENV=1.
 *
 * Errors name an entry and a field. None quotes the raw text, which in CI is
 * a secret the log must not show.
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRepoName } from '../../packages/server/src/git-push/policy.ts';
import { MAX_PUSH_REPOS } from '../../packages/server/src/provisioning/push-keys.ts';
import { PROJECT_NAME, SEED_BOARD_NAME } from './deploy-plan.ts';
import { TOKEN_LABEL } from './lead-usage.ts';
import { reservedProject } from './reserved-names.ts';

/** The repository secret, and the variable a step reads it from. */
export const LIST_ENV = 'CW_PROJECT_MACHINES';
/** The committed example: invented names only (`packages/server/test/project-names-in-ci.test.ts`). */
export const EXAMPLE_FILE = join(dirname(fileURLToPath(import.meta.url)), 'machines.example.json');

type Env = Record<string, string | undefined>;

/** The Mac folder that holds the private lists, outside every checkout. */
export function listDir(env: Env = process.env): string {
  return (
    env.CW_PROJECT_MACHINES_DIR?.trim() ||
    join(homedir(), 'Library', 'Application Support', 'claude-workspaces', 'project-machines')
  );
}
export const machinesFile = (env: Env = process.env): string => join(listDir(env), 'machines.json');
/** The relay's project seats (`infra/org-relay/install-plan.ts`). */
export const seatsFile = (env: Env = process.env): string => join(listDir(env), 'seats.json');

export interface Machine {
  /** The project's public number; optional only in a list no job is named from. */
  number?: number;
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

/** The text as an object; the error never quotes the text. */
function listObject(raw: string): Record<string, unknown> {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    throw new Error('machines.json is not JSON');
  }
  if (v === null || typeof v !== 'object' || Array.isArray(v))
    throw new Error('machines.json is not an object');
  return v as Record<string, unknown>;
}

const isNumber = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) > 0;

/** The machines, checked. Throws naming the entry, so a bad list fails before any deploy. */
export function parseMachines(raw: string): Machine[] {
  const list = listObject(raw).machines;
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
    if (m.number !== undefined && !isNumber(m.number))
      throw new Error(`${project}: number is a whole number from 1`);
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
      ...(m.number !== undefined ? { number: m.number as number } : {}),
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

export type NumberedMachine = Machine & { number: number };

export interface MachineList {
  machines: NumberedMachine[];
  /** Projects whose machine is gone. Their numbers are never used again. */
  retired: { number: number; project: string }[];
  nextNumber: number;
}

/** The whole list, with every number accounted for. */
export function parseMachineList(raw: string): MachineList {
  const o = listObject(raw);
  const machines = parseMachines(raw).map((m): NumberedMachine => {
    if (m.number === undefined) throw new Error(`${m.project}: the machine has no number`);
    return { ...m, number: m.number };
  });
  const nextNumber = o.nextNumber;
  if (!isNumber(nextNumber)) throw new Error('machines.json has no nextNumber');
  if (!Array.isArray(o.retired)) throw new Error('machines.json has no "retired" list');
  const retired = o.retired.map((r: Record<string, unknown>, i) => {
    if (!isNumber(r?.number) || typeof r.project !== 'string' || !PROJECT_NAME.test(r.project))
      throw new Error(`machines.json retired entry ${i} has no number and project`);
    return { number: r.number, project: r.project };
  });
  for (const { project } of retired)
    if (machines.some((m) => m.project === project))
      throw new Error(`machines.json lists ${project} as a machine and as retired`);
  const used = new Set<number>();
  for (const { number } of [...machines, ...retired]) {
    if (used.has(number)) throw new Error(`machines.json uses number ${number} twice`);
    if (number >= nextNumber)
      throw new Error(`machines.json uses number ${number}, and nextNumber is ${nextNumber}`);
    used.add(number);
  }
  if (used.size !== nextNumber - 1) {
    let lost = 1;
    while (used.has(lost)) lost++;
    throw new Error(
      `machines.json has no machine ${lost} and does not retire it: an entry was lost`,
    );
  }
  return { machines, retired, nextNumber };
}

/**
 * The list's text: the secret CI hands a step, or the Mac's file. A CI step
 * without the secret fails here, so no job ends green having deployed nothing.
 */
export function readListText(env: Env = process.env): string {
  const set = env[LIST_ENV];
  if (set?.trim()) return set;
  if (env.GITHUB_ACTIONS) {
    throw new Error(
      `${LIST_ENV} is not set: bun run machine:projects sync on the Mac writes the repository secret, and the step must name it`,
    );
  }
  const path = machinesFile(env);
  if (!existsSync(path))
    throw new Error(`no project machine list at ${path} (docs/process/project-machine.md)`);
  return readFileSync(path, 'utf8');
}

/** The project machines this checkout, the Mac or a CI job works on. Never empty. */
export function readMachines(env: Env = process.env): NumberedMachine[] {
  const { machines } = parseMachineList(readListText(env));
  if (machines.length === 0) throw new Error('machines.json lists no project machine');
  return machines;
}
