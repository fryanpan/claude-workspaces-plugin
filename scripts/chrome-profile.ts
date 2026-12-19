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
 * Chrome process but the crash handler's own names the profile in its
 * arguments (read off `ps` on Linux and macOS), and that is also the whole
 * test for what may be killed here: the path is one `mkdtemp` made for this
 * launch, so no other run's Chrome and no person's can carry it.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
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
  command: string;
}

/** The running processes in a `ps -o pid=,stat=,command=` listing. A zombie is
 *  left out: it can write nothing, and only its parent can clear it. */
function running(psOutput: string): Row[] {
  const rows: Row[] = [];
  for (const line of psOutput.split('\n')) {
    const m = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (m && !m[2]?.startsWith('Z')) rows.push({ pid: Number(m[1]), command: m[3] ?? '' });
  }
  return rows;
}

/** Whether an argument `--<name>=<value>` of `command` has `profile`, or a path
 *  inside it, as its value. */
function names(command: string, profile: string): boolean {
  return `${command} `.split(' --').some((arg) => {
    const value = arg.slice(arg.indexOf('=') + 1);
    return value.startsWith(`${profile} `) || value.startsWith(`${profile}/`);
  });
}

/** The processes in a `ps -o pid=,stat=,command=` listing that use `profile`. */
export function profileUsers(psOutput: string, profile: string): number[] {
  if (!basename(profile).startsWith(PROFILE_PREFIX)) return [];
  return running(psOutput)
    .filter((r) => r.pid !== process.pid && names(r.command, profile))
    .map((r) => r.pid);
}

/**
 * Kill whatever still uses `profile`, remove it, and look again until nothing
 * uses it and it is gone, for at most `KILL_WAIT_MS`. Synchronous, for the
 * `exit` handler. `mainPid` is a Chrome already killed and not yet reaped; it
 * is waited for and never killed here.
 */
export function removeProfile(profile: string, mainPid?: number): void {
  /** The users left, after a kill. Without a `ps`, all there is to ask is the pid. */
  const usersLeft = (): number => {
    const ps = spawnSync('ps', ['-Aww', '-o', 'pid=,stat=,command='], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    if (ps.status !== 0) return mainPid !== undefined && isAlive(mainPid) ? 1 : 0;
    const users = profileUsers(ps.stdout, profile);
    for (const pid of users) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
    if (users.length > 0) return users.length;
    return running(ps.stdout).some((r) => r.pid === mainPid) ? 1 : 0;
  };

  const deadline = Date.now() + KILL_WAIT_MS;
  while (Date.now() < deadline) {
    if (usersLeft() > 0) {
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
