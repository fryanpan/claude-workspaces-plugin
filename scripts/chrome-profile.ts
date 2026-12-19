/**
 * Removing a throwaway Chrome profile so that it stays removed.
 *
 * Chrome is a tree of processes, and killing the first one leaves the rest to
 * notice. The network service is the one that matters: on its way out it opens
 * its cache, which makes the whole profile directory again. Traced on CI: the
 * removal succeeded, and 8ms later a helper's `mkdir` put the profile back
 * with nobody left to look. That was 25 of 1,085 `ui:shot` runs under load.
 *
 * So the order is: no process is using this profile, THEN remove it. Every
 * Chrome process that writes there names the profile in its arguments (read
 * off `ps` on Linux and macOS), and that is the whole test for what is killed:
 * the path is one `mkdtemp` made for this launch, so no other run's Chrome and
 * no person's can carry it.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { basename } from 'node:path';
import { PROFILE_PREFIX } from './ui-shot-lib.ts';

/** How long to wait for a killed Chrome to actually go before removing its profile. */
export const KILL_WAIT_MS = 3000;

/** Block this thread. The `exit` handler is synchronous: no promise settles there. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

interface Row {
  pid: number;
  zombie: boolean;
  command: string;
}

/** The rows of a `ps -o pid=,stat=,command=` listing. */
function rows(psOutput: string): Row[] {
  const out: Row[] = [];
  for (const line of psOutput.split('\n')) {
    const m = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (m) out.push({ pid: Number(m[1]), zombie: !!m[2]?.startsWith('Z'), command: m[3] ?? '' });
  }
  return out;
}

const LIST = 'ps -Aww -o pid=,stat=,command= && echo whole';

/**
 * Every process there is, or null where `ps` cannot say. The last line is the
 * proof of a whole answer: Bun's `spawnSync` handed back the first 4096 bytes
 * with status 0 once in 12,000 listings on CI, which hides every later process.
 */
function listing(): string | null {
  for (let tries = 0; tries < 3; tries++) {
    const ps = spawnSync('/bin/sh', ['-c', LIST], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    if (ps.status !== 0) return null;
    if (ps.stdout.endsWith('\nwhole\n')) return ps.stdout;
  }
  return null;
}

/** Whether an argument `--<name>=<value>` of `command` has `profile`, or a path
 *  inside it, as its value. */
function names(command: string, profile: string): boolean {
  return command.split(' --').some((arg) => {
    const value = `${arg.slice(arg.indexOf('=') + 1)} `;
    return value.startsWith(`${profile} `) || value.startsWith(`${profile}/`);
  });
}

/** The processes in a `ps -o pid=,stat=,command=` listing that use `profile`. */
export function profileUsers(psOutput: string, profile: string): number[] {
  if (!basename(profile).startsWith(PROFILE_PREFIX)) return [];
  return rows(psOutput)
    .filter((r) => r.pid !== process.pid && !r.zombie && names(r.command, profile))
    .map((r) => r.pid);
}

/** SIGKILL every process using `profile`, and say which they were. */
export function killUsers(profile: string, ps: string | null = listing()): number[] {
  const users = profileUsers(ps ?? '', profile);
  for (const pid of users) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
  }
  return users;
}

/** Whether a zombie still has threads at work. On Linux the first thread goes
 *  to zombie while another finishes a disk call the kill could not interrupt. */
function threadsLeft(pid: number): boolean {
  try {
    return readdirSync(`/proc/${pid}/task`).length > 1;
  } catch {
    return false;
  }
}

/** Whether `pid` can still write, by its row in `ps`. */
function canWrite(pid: number, ps: string | null): boolean {
  if (ps === null) return isAlive(pid);
  const row = rows(ps).find((r) => r.pid === pid);
  return row !== undefined && (!row.zombie || threadsLeft(pid));
}

/**
 * Kill whatever still uses `profile`, remove it, and look again until nothing
 * uses it and it is gone, for at most `KILL_WAIT_MS`. Synchronous, for the
 * `exit` handler.
 *
 * `killed` is the processes already sent a SIGKILL: what `killUsers` answered
 * before Chrome was stopped, and Chrome itself. They are followed by pid,
 * because a dying process loses its arguments while its threads can still be
 * in a disk call.
 */
export function removeProfile(profile: string, killed: Iterable<number> = []): void {
  let dying = [...killed];
  const deadline = Date.now() + KILL_WAIT_MS;
  while (Date.now() < deadline) {
    const ps = listing();
    dying = [...new Set([...dying, ...killUsers(profile, ps)])].filter((pid) => canWrite(pid, ps));
    if (dying.length > 0) {
      sleepSync(20);
      continue;
    }
    if (!existsSync(profile)) return;
    // Then round again, so a helper one listing missed is still seen.
    try {
      rmSync(profile, { recursive: true, force: true });
    } catch {}
  }
  rmSync(profile, { recursive: true, force: true });
}
