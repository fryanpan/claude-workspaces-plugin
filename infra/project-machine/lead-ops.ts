#!/usr/bin/env bun
/**
 * `bun run machine:lead`: a project lead's health, read from the Mac, a
 * restart through the Fly API for a machine whose supervisor cannot restart
 * the lead itself, and a request to take the newest release now.
 *
 * The health is `/data/lead/lead-health.json`, which `lead.sh supervise`
 * rewrites on every start, restart and stop. It is read as the `lead` user,
 * bounded in time and size, like the usage file (`token-usage.ts`): the file
 * is the lead's to write, so a steered lead can misreport its own health, and
 * only a state, a time, a count and a reason in the supervisor's own words
 * are taken from it.
 *
 * The restart is `fly machine restart`, with the app's own token
 * (`mac-ops.ts flyTokenFor`), so it works when ssh does not and when the
 * supervisor is down or gone. It restarts the whole machine: the board is
 * down for a boot, and the lead resumes its conversation.
 *
 * A release waits until the lead is idle (`release-wait.sh`). `take-release`
 * writes the file that ends the wait, as `cwrelease`, whose folder it is in.
 */
import { PROJECT_NAME } from './deploy-plan.ts';
import { flyJson, flyOk, onMachine } from './mac-ops.ts';
import { LEAD_ROOT, MACHINE_PATH, asLead, boundedRead, declaredProjects } from './token-usage.ts';

export const HELP = `bun run machine:lead <command>

  status [--project <name>]...
      Each project lead's health: running or DOWN, why, and how many times
      its supervisor restarted it. Every project machines.json lists, or the
      ones named.

  restart --project <name>
      Restart the project's machine through the Fly API, for a lead that is
      DOWN or a supervisor that does not answer, then wait for the lead's
      supervisor to report again. The board is down for a boot.

  take-release --project <name>
      Have the machine take the newest signed release now, without waiting for
      its lead to be idle. The lead's turn is cut off. Does nothing when the
      machine already runs the newest.
`;

const START = 'cw-lead-health-start';

export const healthReadCommand = (root = LEAD_ROOT, path = MACHINE_PATH): string =>
  asLead(`echo ${START}; ${boundedRead(`${root}/lead-health.json`, 1024)}; exit 0`, path);

const ASKED = 'cw-release-asked';
const OLD_IMAGE = 'cw-release-old-image';

/** Writes release-wait.sh's take-now file. An image from before it has no wait to end. */
const takeReleaseCommand = (path = MACHINE_PATH): string =>
  [
    `if [ ! -f /app/infra/project-machine/release-wait.sh ]; then echo ${OLD_IMAGE}; exit 0; fi`,
    `env -i PATH=${path} setpriv --reuid=cwrelease --regid=cwrelease --init-groups -- touch /data/releases/take-now && echo ${ASKED}`,
  ].join('; ');

export interface Health {
  state: 'running' | 'down';
  /** Seconds since the epoch, on the machine's clock. */
  at: number;
  why: string;
  restarts: number;
}

/** The supervisor's reasons are letters, digits, spaces and a few marks; nothing else is shown. */
const WHY = /^[A-Za-z0-9 ,'-]{1,120}$/;

export function parseHealth(stdout: string): Health | null {
  const lines = stdout.split(/\r?\n/);
  const at = lines.indexOf(START);
  if (at < 0) return null;
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(lines[at + 1] ?? '');
  } catch {
    return null;
  }
  if (o === null || typeof o !== 'object') return null;
  const { state, at: when, why, restarts } = o;
  if (state !== 'running' && state !== 'down') return null;
  if (typeof when !== 'number' || !Number.isInteger(when) || when <= 0) return null;
  if (typeof why !== 'string' || !WHY.test(why)) return null;
  if (typeof restarts !== 'number' || !Number.isInteger(restarts) || restarts < 0) return null;
  return { state, at: when, why, restarts };
}

export interface LeadOpsIo {
  onMachine?: (app: string, command: string) => string;
  flyJson?: <T>(args: string[]) => T;
  flyOk?: (args: string[]) => string;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  declared?: () => string[];
  log?: (line: string) => void;
}

const named = (args: string[]): string[] =>
  args.flatMap((a, i) => (a === '--project' ? [args[i + 1] ?? ''] : []));

function checkProject(p: string): string {
  if (!PROJECT_NAME.test(p)) throw new Error(`${p} is not a project name`);
  return p;
}

const stamp = (s: number): string => `${new Date(s * 1000).toISOString().slice(0, 16)}Z`;

export function healthLine(project: string, h: Health | null, nowMs: number): string {
  if (h === null)
    return `${project}: no health reading (no lead, or an image older than this code)`;
  const ago = Math.max(0, Math.floor((nowMs - h.at * 1000) / 60_000));
  if (h.state === 'down') {
    return `${project}: DOWN since ${stamp(h.at)}: ${h.why}. Restart it: bun run machine:lead restart --project ${project}`;
  }
  return `${project}: running; ${h.restarts} automatic restart(s); last: ${h.why}, ${ago} min ago`;
}

function readHealth(project: string, io: LeadOpsIo): Health | null {
  return parseHealth((io.onMachine ?? onMachine)(`cw-${project}`, healthReadCommand()));
}

function status(args: string[], io: LeadOpsIo): number {
  const log = io.log ?? console.log;
  const projects = named(args).length > 0 ? named(args) : (io.declared ?? declaredProjects)();
  let failed = false;
  for (const p of projects.map(checkProject)) {
    try {
      const h = readHealth(p, io);
      if (h?.state === 'down') failed = true;
      log(healthLine(p, h, (io.now ?? Date.now)()));
    } catch {
      failed = true;
      log(`${p}: could not read the machine`);
    }
  }
  return failed ? 1 : 0;
}

interface FlyMachine {
  id: string;
  state: string;
}

async function restart(args: string[], io: LeadOpsIo): Promise<number> {
  const log = io.log ?? console.log;
  const [project, more] = named(args);
  if (!project || more !== undefined) {
    console.error(HELP);
    return 2;
  }
  const app = `cw-${checkProject(project)}`;
  const list = () =>
    (io.flyJson ?? flyJson)<FlyMachine[]>(['machine', 'list', '--app', app]).filter(
      (m) => m.state !== 'destroyed',
    );
  const sleep = io.sleep ?? Bun.sleep;
  const now = io.now ?? Date.now;
  const machines = list();
  if (machines.length === 0) throw new Error(`${app} has no machine; run machine:deploy first`);
  // What the old supervisor last wrote, so its file is never read as the new one's.
  let before: Health | null = null;
  try {
    before = readHealth(project, io);
  } catch {
    // A machine that does not answer ssh is the case this command is for.
  }
  for (const m of machines) {
    log(`[lead] ${app}: restarting machine ${m.id} (was ${m.state})`);
    (io.flyOk ?? flyOk)(['machine', 'restart', m.id, '--app', app]);
  }
  for (let i = 0; i < 60; i++) {
    const ids = new Set(
      list()
        .filter((m) => m.state === 'started')
        .map((m) => m.id),
    );
    if (machines.every((m) => ids.has(m.id))) break;
    if (i === 59) throw new Error(`${app}'s machine did not start again`);
    await sleep(2000);
  }
  log(`[lead] ${app}: the machine is started; waiting for the lead's supervisor`);
  // A fresh supervisor writes "supervisor started" with no restarts as it
  // starts. Matched on the file's content, never on a time: the machine's
  // clock and this Mac's may differ.
  for (let i = 0; i < 40; i++) {
    let h: Health | null = null;
    try {
      h = readHealth(project, io);
    } catch {
      // ssh is not up yet in the first seconds of a boot.
    }
    const fresh =
      h !== null &&
      h.state === 'running' &&
      h.why === 'supervisor started' &&
      h.restarts === 0 &&
      (before === null || h.at !== before.at || h.why !== before.why);
    if (fresh && h) {
      log(healthLine(project, h, now()));
      return 0;
    }
    await sleep(3000);
  }
  log(
    `[lead] ${app}: the machine restarted, but its lead's supervisor has not reported: read fly logs -a ${app}`,
  );
  return 1;
}

function takeRelease(args: string[], io: LeadOpsIo): number {
  const log = io.log ?? console.log;
  const [project, more] = named(args);
  if (!project || more !== undefined) {
    console.error(HELP);
    return 2;
  }
  const app = `cw-${checkProject(project)}`;
  const answer = (io.onMachine ?? onMachine)(app, takeReleaseCommand()).split(/\r?\n/);
  if (answer.includes(ASKED)) {
    log(
      `[lead] ${app}: asked. It checks for a release within 10 seconds and restarts if there is a newer one; read fly logs -a ${app}`,
    );
    return 0;
  }
  if (answer.includes(OLD_IMAGE)) {
    log(`[lead] ${app}: its image has no wait for the lead; it takes a release at its next check`);
    return 0;
  }
  throw new Error(`${app} did not confirm the request`);
}

export async function runLeadOps(args: string[], io: LeadOpsIo = {}): Promise<number> {
  const [command, ...rest] = args;
  try {
    switch (command) {
      case 'status':
        return status(rest, io);
      case 'restart':
        return await restart(rest, io);
      case 'take-release':
        return takeRelease(rest, io);
      case 'help':
      case '--help':
        console.log(HELP);
        return 0;
      default:
        console.error(HELP);
        return 2;
    }
  } catch (err) {
    console.error(`[lead] FAILED: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

if (import.meta.main) {
  process.exit(await runLeadOps(process.argv.slice(2)));
}
