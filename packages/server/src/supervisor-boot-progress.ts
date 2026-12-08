/**
 * Is a server that has not bound its port yet still getting somewhere?
 *
 * The first-bind grace (`supervisor-restarts.ts`) is a length of time, and a
 * length of time cannot tell a slow boot from a stuck one. On 8 December the
 * Mac was so loaded that boots ran past 240s, then 480s, then 960s, and the
 * watchdog killed each one; once the load let up, a boot bound in 9.6s.
 *
 * So once the grace has run out, the watchdog asks one more question before it
 * counts an unbound port against the server: has the child used CPU since the
 * last check? The signal is the child's own CPU time from `ps`, for three
 * reasons:
 *
 *   - It needs nothing from the server. `createServer` hydrates synchronously,
 *     so a heartbeat timer in the child could not fire during the very part of
 *     the boot that is slow, and module loading comes before any line of the
 *     server runs at all.
 *   - A hung boot uses none. The hangs this watchdog has met were a main
 *     thread parked in a file open (a consent dialog, a cloud file) and an
 *     event loop waiting on nothing; both read as a flat CPU line.
 *   - A boot on a loaded machine still gets CPU, only less of it. The bar
 *     below is 0.5s of CPU in a 30s check interval, under 2% of one core.
 *
 * What it cannot see: a child spinning in a loop that never ends reads as
 * progress. `FIRST_BIND_PROGRESS_CEILING_MS` bounds that case, and the
 * three-per-hour restart limit still bounds everything.
 */
import type { RunCommand } from './supervisor-hang-capture.ts';

/** CPU time a child must gain between two checks to count as booting. */
export const FIRST_BIND_MIN_CPU_PROGRESS_MS = 500;
/**
 * However much CPU it uses, a boot that has not bound by this point is
 * restarted. It exists for a child spinning in a loop, and sits well past
 * the 960s the grace's own backoff can reach.
 */
export const FIRST_BIND_PROGRESS_CEILING_MS = 60 * 60_000;
/** How long `ps` gets before the sample counts as unread. */
export const CPU_SAMPLE_TIMEOUT_MS = 5_000;

/**
 * `ps -o time=` in milliseconds. macOS prints `[[dd-]hh:]mm:ss.cc`, Linux
 * `[dd-]hh:mm:ss`; both are read. Null for anything else.
 */
export function parseCpuTime(raw: string): number | null {
  const m = /^\s*(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)\s*$/.exec(raw);
  if (!m) return null;
  const [, days, hours, minutes, seconds] = m;
  const ms =
    ((Number(days ?? 0) * 24 + Number(hours ?? 0)) * 60 + Number(minutes)) * 60_000 +
    Number(seconds) * 1000;
  return Number.isFinite(ms) ? Math.round(ms) : null;
}

/** Reads one process's CPU time, or null when `ps` could not say. */
export function childCpuTime(
  pid: number | undefined,
  run: RunCommand,
  timeoutMs = CPU_SAMPLE_TIMEOUT_MS,
): () => Promise<number | null> {
  return async () => {
    if (pid === undefined) return null;
    const r = await run('ps', ['-o', 'time=', '-p', String(pid)], { timeoutMs });
    return r.code === 0 ? parseCpuTime(r.stdout) : null;
  };
}

export interface BootProgressReading {
  /** The child gained at least the bar since the previous reading. */
  advanced: boolean;
  /** CPU ms gained since the previous reading; null when either was unread. */
  gainedMs: number | null;
}

/**
 * Compares each reading with the one before it. An unread sample is never
 * progress: a watchdog that cannot see the child falls back to the plain
 * grace, which is what it did before this file existed.
 */
export function createBootProgress(
  sample: () => Promise<number | null>,
  minGainMs = FIRST_BIND_MIN_CPU_PROGRESS_MS,
): { read(): Promise<BootProgressReading> } {
  let last: number | null = null;
  return {
    async read() {
      let now: number | null = null;
      try {
        now = await sample();
      } catch {
        now = null;
      }
      const gainedMs = now !== null && last !== null ? now - last : null;
      last = now;
      return { advanced: gainedMs !== null && gainedMs >= minGainMs, gainedMs };
    },
  };
}
