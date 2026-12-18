#!/usr/bin/env bun
/**
 * `bun run machine:ready <project>`: whether a project's machine is ready to
 * be used, run on the Mac as the last step of setting one up.
 *
 * One command on the machine reports what it found (`ready-probe.ts`), this
 * Mac adds what only it can see (`ready-mac.ts`), and `ready-judge.ts` gives
 * each check PASS, FAIL or UNKNOWN. UNKNOWN is a check that could not be
 * read; it is not a pass, and the command exits 0 only when every check
 * passes. It changes nothing on the machine, sends no message and wakes no
 * agent. A push is never tried.
 */
import { PROJECT_NAME } from './deploy-plan.ts';
import { onMachine } from './mac-ops.ts';
import { type ProbeFacts, type ProbeMiss, parseProbe } from './ready-facts.ts';
import { type Check, judge } from './ready-judge.ts';
import { type MacFacts, readMac, realMacIo } from './ready-mac.ts';
import { probeCommand } from './ready-probe.ts';

const DEFAULT_SECONDS = 60;

export const HELP = `bun run machine:ready <project> [--seconds <n>] [--home-remotes <path>]

  Checks one project's machine and prints PASS, FAIL or UNKNOWN for each of:
  board events, background CPU, board speed, Home, git, relay messages, the
  release, and the lead session. Exits 0 only when every check passes.

  --seconds <n>          how long to measure CPU (10 to 600, default ${DEFAULT_SECONDS})
  --home-remotes <path>  the file CW_HOME_REMOTES_FILE names; default, that
                         variable
`;

export interface ReadyIo {
  onMachine?: (app: string, command: string) => string;
  readMac?: (project: string, board: string | null) => Promise<MacFacts>;
  now?: () => number;
  log?: (line: string) => void;
}

interface Options {
  project: string;
  seconds: number;
  homeRemotes: string | undefined;
}

export function parseArgs(args: readonly string[]): Options | null {
  const out: Options = {
    project: '',
    seconds: DEFAULT_SECONDS,
    homeRemotes: process.env.CW_HOME_REMOTES_FILE?.trim() || undefined,
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '--seconds') out.seconds = Number(args[++i]);
    else if (a === '--home-remotes') {
      const path = args[++i];
      if (!path) return null;
      out.homeRemotes = path;
    } else if (out.project === '' && PROJECT_NAME.test(a)) out.project = a;
    else return null;
  }
  const ok = Number.isInteger(out.seconds) && out.seconds >= 10 && out.seconds <= 600;
  return ok && out.project !== '' ? out : null;
}

export const checkLine = (c: Check): string =>
  `${c.verdict.padEnd(7)}  ${c.name.padEnd(14)}  ${c.line}`;

function readMachine(project: string, seconds: number, io: ReadyIo): ProbeFacts | ProbeMiss {
  try {
    return parseProbe((io.onMachine ?? onMachine)(`cw-${project}`, probeCommand(seconds)));
  } catch {
    // The error could quote the machine's output, so it is not shown.
    return 'unreadable';
  }
}

export async function runReady(args: readonly string[], io: ReadyIo = {}): Promise<number> {
  const log = io.log ?? console.log;
  if (args.includes('--help')) {
    log(HELP);
    return 0;
  }
  const o = parseArgs(args);
  if (o === null) {
    log(HELP);
    return 2;
  }
  log(`Checking cw-${o.project}. The CPU check takes ${o.seconds} seconds.`);
  const probe = readMachine(o.project, o.seconds, io);
  const board = typeof probe === 'string' ? null : probe.board;
  const mac = await (io.readMac ?? ((p, b) => readMac(realMacIo(o.homeRemotes), p, b)))(
    o.project,
    board,
  );
  const checks = judge(o.project, probe, mac, (io.now ?? Date.now)());
  for (const c of checks) log(checkLine(c));
  const passed = checks.filter((c) => c.verdict === 'PASS').length;
  log(
    passed === checks.length
      ? `${o.project} is ready: all ${checks.length} checks pass.`
      : `${o.project} is NOT ready: ${passed} of ${checks.length} checks pass.`,
  );
  return passed === checks.length ? 0 : 1;
}

if (import.meta.main) process.exit(await runReady(process.argv.slice(2)));
