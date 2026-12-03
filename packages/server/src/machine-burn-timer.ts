/**
 * Prod copies each project machine lead's token counts to this Mac every 15
 * minutes, so budget watch shows a lead on Fly beside the Mac's projects
 * without anybody starting a loop by hand.
 *
 * The copy is `machine:tokens burn` (`infra/project-machine/machine-burn.ts`),
 * which writes transcript-shaped lines under
 * `~/.claude/projects/cw-machine-<project>/`, the folder budget watch reads.
 * It reads each machine over `fly ssh console` with `spawnSync`, so it runs
 * here as a child process: a slow machine never blocks this server's event
 * loop. One round at a time; a round past `ROUND_TIMEOUT_MS` is killed.
 *
 * `fly` is looked for on PATH and then where Homebrew and Fly's installer put
 * it, because prod's launchd PATH is bun's directory and the system's only.
 * Without it every round is skipped, and the boot line says so once. A round
 * in which no machine answered (no network, no token) logs one line when it
 * starts happening and nothing after, until a machine answers again.
 *
 * Armed only when `--machine-burn-interval-ms` is set, which `scripts/serve.ts`
 * passes in prod alone: dev, staging and tests never touch the Mac's
 * `~/.claude/projects`.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

export const ROUND_TIMEOUT_MS = 10 * 60_000;

/** One project's pull, as `machine:tokens burn --json` prints it. */
export interface BurnRow {
  project: string;
  added: number;
  lastFiveHours: number;
  error?: string;
}

export function parseBurnRows(stdout: string): BurnRow[] {
  const rows: BurnRow[] = [];
  for (const line of stdout.split('\n')) {
    let o: Partial<BurnRow>;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (
      o === null ||
      typeof o !== 'object' ||
      typeof o.project !== 'string' ||
      typeof o.added !== 'number' ||
      typeof o.lastFiveHours !== 'number'
    ) {
      continue;
    }
    rows.push({
      project: o.project,
      added: o.added,
      lastFiveHours: o.lastFiveHours,
      ...(typeof o.error === 'string' ? { error: o.error } : {}),
    });
  }
  return rows;
}

/** The round's one line: each project's new turns and last five hours, or its error. */
export function roundLine(rows: readonly BurnRow[]): string {
  const parts = rows.map((r) =>
    r.error
      ? `${r.project} ${r.error}`
      : `${r.project} +${r.added} turns, ${(r.lastFiveHours / 1e6).toFixed(1)}M tokens/5h`,
  );
  return `[feedback]   machine-burn: ${parts.length > 0 ? parts.join('; ') : 'no project has a lead'}`;
}

/** What one round produced: the rows, or null when it could not run at all. */
export type BurnRound = () => Promise<BurnRow[] | null>;

export interface MachineBurnTimer {
  /** One round now; resolves when it is done. A round already running is not doubled. */
  tick(): Promise<void>;
  stop(): void;
}

export interface MachineBurnTimerOptions {
  intervalMs: number;
  round: BurnRound;
  log?: (line: string) => void;
  /** The clock: `setInterval` and `clearInterval` by default. */
  every?: (fn: () => void, ms: number) => unknown;
  cancel?: (handle: unknown) => void;
}

export function createMachineBurnTimer(opts: MachineBurnTimerOptions): MachineBurnTimer {
  const log = opts.log ?? console.log;
  let running: Promise<void> | null = null;
  let unreachable = false;

  const once = async () => {
    let rows: BurnRow[] | null;
    try {
      rows = await opts.round();
    } catch {
      rows = null;
    }
    // Nothing answered: say so once, then stay quiet until something does.
    if (rows === null || (rows.length > 0 && rows.every((r) => r.error))) {
      if (!unreachable) {
        log('[feedback]   machine-burn: no machine answered; skipping until one does');
      }
      unreachable = true;
      return;
    }
    unreachable = false;
    log(roundLine(rows));
  };

  const tick = (): Promise<void> => {
    if (!running) running = once().finally(() => (running = null));
    return running;
  };

  const handle = (opts.every ?? ((fn, ms) => setInterval(fn, ms)))(
    () => void tick(),
    opts.intervalMs,
  );
  // Never hold the process open for a copy.
  (handle as { unref?: () => void } | null)?.unref?.();
  return {
    tick,
    stop: () =>
      (opts.cancel ?? ((h) => clearInterval(h as ReturnType<typeof setInterval>)))(handle),
  };
}

/** `fly`, on PATH or where Homebrew and Fly's installer put it; null when none. */
export function findFly(
  path = process.env.PATH ?? '',
  exists: (p: string) => boolean = existsSync,
): string | null {
  const dirs = [
    ...path.split(delimiter).filter(Boolean),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    join(homedir(), '.fly', 'bin'),
  ];
  for (const d of dirs) {
    const bin = join(d, 'fly');
    if (exists(bin)) return bin;
  }
  return null;
}

/** The real round: `bun tokens.ts burn --json` from this checkout, with `fly` on its PATH. */
export function burnRoundFromRepo(
  repoRoot: string,
  fly: string,
  timeoutMs = ROUND_TIMEOUT_MS,
): BurnRound {
  const script = join(repoRoot, 'infra', 'project-machine', 'tokens.ts');
  return () =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [script, 'burn', '--json'], {
        cwd: repoRoot,
        env: { ...process.env, PATH: `${dirname(fly)}${delimiter}${process.env.PATH ?? ''}` },
        stdio: ['ignore', 'pipe', 'ignore'],
        // A group of its own, so a timeout ends the fly ssh it waits on too.
        detached: true,
      });
      let out = '';
      child.stdout?.on('data', (d: Buffer) => {
        out += d.toString();
      });
      const timer = setTimeout(() => {
        try {
          if (child.pid) process.kill(-child.pid, 'SIGKILL');
        } catch {
          child.kill('SIGKILL');
        }
      }, timeoutMs);
      child.on('error', () => {
        clearTimeout(timer);
        resolve(null);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        const rows = parseBurnRows(out);
        // A run that failed before printing a row (machines.json unreadable,
        // a broken import, a timeout) is a failed round, not an empty fleet.
        resolve(code !== 0 && rows.length === 0 ? null : rows);
      });
    });
}

/** Arm the timer in prod; null, and one line saying why, when it cannot run. */
export function startMachineBurnTimer(
  intervalMs: number,
  repoRoot: string,
  log: (line: string) => void = console.log,
): MachineBurnTimer | null {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return null;
  const fly = findFly();
  if (!fly) {
    log('[feedback]   machine-burn: off — no fly CLI on PATH, in /opt/homebrew/bin or ~/.fly/bin');
    return null;
  }
  log(
    `[feedback]   machine-burn: every ${Math.round(intervalMs / 60_000)} min (project leads' token counts for budget watch)`,
  );
  return createMachineBurnTimer({ intervalMs, round: burnRoundFromRepo(repoRoot, fly), log });
}
