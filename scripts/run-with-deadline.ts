/**
 * Run one command to completion or to a deadline, whichever comes first.
 *
 * `scripts/test-server.ts` runs each chunk of the server suite through this.
 * Before it did, a chunk that never finished held its CI job until GitHub's
 * six-hour limit cancelled it (run 47870089846, `server (3)`, 7 December
 * 2026), and because the runner prints a chunk's output only when the chunk
 * ends, the log did not say which files it held.
 *
 * The command is started as the leader of a new process group (`detached`),
 * so on expiry one `kill(-pgid)` stops it and every process it started — a
 * test's spawned server included — and nothing else on the machine. A
 * descendant that calls `setsid` itself escapes the group; that is the one
 * case this does not reach.
 *
 * Node's `child_process`, not `Bun.spawn`, so the vitest suite (which runs
 * scripts/ tests on node) can drive it with a real child.
 */
import { type ChildProcess, spawn } from 'node:child_process';

export interface DeadlineResult {
  /** The command's exit code; 1 when a signal stopped it or it timed out. */
  exitCode: number;
  /** Everything it wrote to stdout then stderr, up to the moment it ended. */
  output: string;
  /** True when the deadline expired and the process group was killed. */
  timedOut: boolean;
}

/** Arms a timer and returns its cancel. Injectable so a test fires it on cue. */
export type ArmTimer = (fire: () => void, ms: number) => () => void;

/** How long a killed chunk's pipes may stay open before reading stops. */
const DRAIN_MS = 5_000;

const realTimer: ArmTimer = (fire, ms) => {
  const t = setTimeout(fire, ms);
  return () => clearTimeout(t);
};

export interface DeadlineOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  deadlineMs: number;
  armTimer?: ArmTimer;
  /**
   * Called once the child is spawned, with a reader for what it has printed
   * so far, so a caller can kill it on a signal of its own and still report.
   */
  onSpawn?: (child: ChildProcess, partial: () => string) => void;
}

/** SIGKILL the whole process group `pid` leads. Already gone is fine. */
export function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // ESRCH: every member already exited.
  }
}

export function runWithDeadline(cmd: string[], opts: DeadlineOptions): Promise<DeadlineResult> {
  const [bin, ...args] = cmd;
  if (bin === undefined) throw new Error('runWithDeadline: empty command');
  return new Promise((resolvePromise) => {
    const child = spawn(bin, args, {
      cwd: opts.cwd,
      env: opts.env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    opts.onSpawn?.(child, () => `${out}${err}`);
    child.stdout?.setEncoding('utf8').on('data', (d: string) => {
      out += d;
    });
    child.stderr?.setEncoding('utf8').on('data', (d: string) => {
      err += d;
    });

    let settled = false;
    let killed = false;
    let exitCode: number | null = null;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (timedOut: boolean): void => {
      if (settled) return;
      settled = true;
      cancel();
      clearTimeout(drainTimer);
      resolvePromise({
        exitCode: timedOut ? 1 : (exitCode ?? 1),
        output: `${out}${err}`,
        timedOut,
      });
    };

    // Armed until every stdio stream closes, not just until exit: a chunk
    // whose bun exited but whose spawned server still holds the pipe has not
    // finished either, and waiting on it is the same hang.
    const cancel = (opts.armTimer ?? realTimer)(() => {
      killed = true;
      killGroup(child.pid);
      // `close` normally follows once the group is dead and the pipes have
      // drained, keeping the last lines it wrote. Only a descendant that left
      // the group can hold a pipe past that; stop reading after DRAIN_MS.
      drainTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(true);
      }, DRAIN_MS);
    }, opts.deadlineMs);

    child.on('exit', (code) => {
      exitCode = code;
    });
    child.on('close', () => finish(killed));
    child.on('error', (e) => {
      err += `${String(e)}\n`;
      finish(false);
    });
  });
}
