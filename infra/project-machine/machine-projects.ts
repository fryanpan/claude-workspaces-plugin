#!/usr/bin/env bun
/**
 * `bun run machine:projects`: the private list of project machines, on the
 * Mac and in GitHub (`machine-list.ts` says what it holds).
 *
 *   bun run machine:projects list
 *   bun run machine:projects add <project> [--memory <MB>] [--lead-token <label>]
 *       [--lead-board <board id>] [--seed-board <name>] [--seed-owner-only]
 *       [--push-repo <owner/name>]... [--new-list]
 *   bun run machine:projects retire <project>
 *   bun run machine:projects sync
 *
 * `add` gives the project the next number, which is its public name from then
 * on, and sends the list. `retire` takes the machine off the list and keeps
 * its number, so no later project gets that number's environment; it deletes
 * nothing on Fly. `sync` sends the list after an edit by hand. Bryan's own
 * `gh` login writes the repository secret CW_PROJECT_MACHINES, the list going
 * in on stdin: no commit, no merge and no Fly call.
 *
 * No merge reviews this list, so each send says what it changes against the
 * last list sent and keeps a dated copy of what it sent in `history/` beside
 * it. Every check a merge used to run (`parseMachineList`) runs here first
 * and again in each job that reads the list.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { HANDOFF_REPO, writePrivate } from '../handoff/mac-store.ts';
import {
  LIST_ENV,
  type MachineList,
  type NumberedMachine,
  machinesFile,
  parseMachineList,
} from './machine-list.ts';

export interface ProjectsIo {
  /** The Mac's list, or null when there is none. */
  read: () => string | null;
  write: (text: string) => void;
  /** The list last sent, or null when none was. */
  lastSent: () => string | null;
  keepSent: (text: string) => void;
  /** `gh <args>`, `input` on stdin; the exit status and stderr. */
  gh: (args: string[], input: string) => { status: number; stderr: string };
  out: (s: string) => void;
  err: (s: string) => void;
}

export const USAGE = `usage: bun run machine:projects list | sync | retire <project>
       bun run machine:projects add <project> [--memory <MB>] [--lead-token <label>] [--lead-board <board id>]
           [--seed-board <name>] [--seed-owner-only] [--push-repo <owner/name>]... [--new-list]
`;

type Raw = { nextNumber: number; machines: Record<string, unknown>[]; retired: unknown[] };

const pretty = (o: unknown) => `${JSON.stringify(o, null, 2)}\n`;

/** One machine's settings as short lines, for saying what a change changes. */
function settings(m: NumberedMachine): Map<string, string> {
  return new Map(
    Object.entries(m)
      .filter(([k]) => k !== 'project')
      .map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : String(v)]),
  );
}

/** What `next` changes against `prev`, one line per project and setting. */
export function changes(prev: MachineList | null, next: MachineList): string[] {
  const before = new Map((prev?.machines ?? []).map((m) => [m.project, settings(m)]));
  const after = new Map(next.machines.map((m) => [m.project, settings(m)]));
  const lines: string[] = [];
  for (const [project, now] of after) {
    const was = before.get(project);
    if (!was) {
      lines.push(`${project}: added`);
    }
    for (const k of new Set([...(was?.keys() ?? []), ...now.keys()])) {
      const a = was?.get(k);
      const b = now.get(k);
      if (a !== b) lines.push(`${project}: ${k} ${a ?? 'unset'} -> ${b ?? 'unset'}`);
    }
  }
  for (const project of before.keys()) if (!after.has(project)) lines.push(`${project}: removed`);
  return lines;
}

/** Check the list, say what it changes, send it. Exit code. */
function send(text: string, io: ProjectsIo): number {
  const list = parseMachineList(text);
  if (list.machines.length === 0) throw new Error('machines.json lists no project machine');
  const lastText = io.lastSent();
  let last: MachineList | null = null;
  try {
    last = lastText === null ? null : parseMachineList(lastText);
  } catch {
    io.err('The copy of the last list sent could not be read, so every setting shows as new.\n');
  }
  const diff = changes(last, list);
  io.out(
    diff.length > 0
      ? `Changes since the last list sent:\n${diff.map((d) => `  ${d}\n`).join('')}`
      : 'Nothing changed since the last list sent.\n',
  );
  // One line: GitHub masks a secret line by line, and a bare "{" would be one.
  const line = JSON.stringify(JSON.parse(text));
  const r = io.gh(['secret', 'set', LIST_ENV, '--repo', HANDOFF_REPO], line);
  if (r.status !== 0) {
    io.err(
      `gh secret set ${LIST_ENV} failed: ${r.stderr.trim()}\nThe Mac's list is saved and GitHub's is the old one: run bun run machine:projects sync.\n`,
    );
    return 1;
  }
  io.keepSent(text);
  io.out(`Sent ${list.machines.length} machine(s) to GitHub as ${LIST_ENV}.\n`);
  return 0;
}

function current(io: ProjectsIo): string {
  const text = io.read();
  if (text === null)
    throw new Error(
      'there is no machine list on this Mac. A list started again from 1 would give a project another one’s environment, so restore the newest copy in history/; pass --new-list to add only if there has never been a machine',
    );
  return text;
}

function add(project: string, v: AddFlags, io: ProjectsIo): number {
  const fresh = v['new-list'] === true;
  if (fresh && io.read() !== null) throw new Error('there is a list already: drop --new-list');
  const text = fresh ? pretty({ nextNumber: 1, machines: [], retired: [] }) : current(io);
  const before = parseMachineList(text);
  if (before.retired.some((r) => r.project === project))
    throw new Error(
      `${project} is retired: move its entry back from "retired" by hand, with its own number, and run sync`,
    );
  const raw = JSON.parse(text) as Raw;
  const number = before.nextNumber;
  raw.machines.push({
    number,
    project,
    ...(v.memory === undefined ? {} : { memory: Number(v.memory) }),
    ...(v['lead-token'] === undefined ? {} : { leadToken: v['lead-token'] }),
    ...(v['lead-board'] === undefined ? {} : { leadBoard: v['lead-board'] }),
    ...(v['push-repo'] === undefined ? {} : { pushRepos: v['push-repo'] }),
    ...(v['seed-board'] === undefined ? {} : { seedBoard: v['seed-board'] }),
    ...(v['seed-owner-only'] ? { seedOwnerOnly: true } : {}),
  });
  raw.nextNumber = number + 1;
  const next = pretty(raw);
  parseMachineList(next);
  io.write(next);
  io.out(`${project} is machine ${number}; its GitHub Environment is fly-p${number}.\n`);
  const code = send(next, io);
  if (code === 0)
    io.out(
      `Next, once the router config is applied: gh workflow run fly-provision.yml --ref main -f machine=${number}\n`,
    );
  return code;
}

function retire(project: string, io: ProjectsIo): number {
  const text = current(io);
  const list = parseMachineList(text);
  const gone = list.machines.find((m) => m.project === project);
  if (!gone) throw new Error(`machines.json lists no project ${project}`);
  const raw = JSON.parse(text) as Raw;
  raw.machines = raw.machines.filter((m) => m.project !== project);
  raw.retired.push({ number: gone.number, project });
  const next = pretty(raw);
  if (parseMachineList(next).machines.length === 0)
    throw new Error(`${project} is the only machine, and a list with none is refused`);
  io.write(next);
  io.out(`${project} is retired; number ${gone.number} stays its own. Its Fly app still runs.\n`);
  return send(next, io);
}

const ADD_OPTIONS = {
  memory: { type: 'string' },
  'lead-token': { type: 'string' },
  'lead-board': { type: 'string' },
  'seed-board': { type: 'string' },
  'seed-owner-only': { type: 'boolean' },
  'push-repo': { type: 'string', multiple: true },
  'new-list': { type: 'boolean' },
} as const;
type AddFlags = ReturnType<typeof parseArgs<{ options: typeof ADD_OPTIONS }>>['values'];

/** Exit code: 0 done, 1 refused or failed, 2 bad usage. */
export function machineProjects(argv: string[], io: ProjectsIo): number {
  let parsed: { values: AddFlags; positionals: string[] };
  try {
    parsed = parseArgs({ args: argv, options: ADD_OPTIONS, allowPositionals: true });
  } catch (e) {
    io.err(`${e instanceof Error ? e.message : String(e)}\n${USAGE}`);
    return 2;
  }
  const [verb, project, ...rest] = parsed.positionals;
  const wantsProject = verb === 'add' || verb === 'retire';
  const known = wantsProject || verb === 'list' || verb === 'sync';
  const flagged = Object.keys(parsed.values).length > 0;
  if (
    !known ||
    wantsProject !== (project !== undefined) ||
    rest.length ||
    (flagged && verb !== 'add')
  ) {
    io.err(USAGE);
    return 2;
  }
  try {
    if (verb === 'add') return add(project as string, parsed.values, io);
    if (verb === 'retire') return retire(project as string, io);
    const text = current(io);
    if (verb === 'sync') return send(text, io);
    const list = parseMachineList(text);
    for (const m of list.machines) {
      const s = settings(m);
      s.delete('number');
      io.out(`${m.number}  ${m.project}  ${[...s].map(([k, x]) => `${k} ${x}`).join('; ')}\n`);
    }
    for (const r of list.retired) io.out(`${r.number}  ${r.project}  retired\n`);
    return 0;
  } catch (e) {
    io.err(`${e instanceof Error ? e.message : String(e)}\nNothing was sent.\n`);
    return 1;
  }
}

/** The Mac's files and Bryan's `gh` login. `now` names the kept copy. */
export function realProjectsIo(
  now: () => Date = () => new Date(),
  env: Record<string, string | undefined> = process.env,
): ProjectsIo {
  const file = machinesFile(env);
  const history = join(dirname(file), 'history');
  return {
    read: () => (existsSync(file) ? readFileSync(file, 'utf8') : null),
    write: (text) => writePrivate(file, text),
    lastSent: () => {
      if (!existsSync(history)) return null;
      const newest = readdirSync(history)
        .filter((f) => f.endsWith('.json'))
        .sort()
        .at(-1);
      return newest === undefined ? null : readFileSync(join(history, newest), 'utf8');
    },
    keepSent: (text) =>
      writePrivate(join(history, `${now().toISOString().replaceAll(':', '-')}.json`), text),
    gh: (args, input) => {
      const r = spawnSync('gh', args, { encoding: 'utf8', input });
      return { status: r.status ?? 1, stderr: r.stderr ?? '' };
    },
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
  };
}

if (import.meta.main) process.exit(machineProjects(process.argv.slice(2), realProjectsIo()));
