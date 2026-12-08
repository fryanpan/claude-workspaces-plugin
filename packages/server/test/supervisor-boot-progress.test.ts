/**
 * A slow first bind is left alone while the child uses CPU; a hung one is
 * still restarted.
 *
 * On 8 December the Mac was so loaded that boots ran past the 240s, 480s and
 * 960s first-bind graces, and the watchdog killed four of them. These drive
 * one watchdog on an injected clock with a scripted CPU reading in place of
 * `ps`, so a boot of any length costs what the arithmetic costs. The grace
 * without a progress reading is `supervisor-health.test.ts`.
 */
import { describe, expect, it } from 'bun:test';
import {
  FIRST_BIND_PROGRESS_CEILING_MS,
  childCpuTime,
  createBootProgress,
  parseCpuTime,
} from '../src/supervisor-boot-progress.ts';
import { spawnCommand } from '../src/supervisor-hang-capture.ts';
import { type HealthVerdict, createHealthWatchdog } from '../src/supervisor-health.ts';
import { memoryLedger } from './supervisor-ledger-stub.ts';

const TICK = 30_000;
const GRACE = 240_000;
const MIN = 60_000;

/**
 * Ticks a watchdog every TICK until `untilMs` or a restart. `cpuAt(t)` is the
 * child's total CPU ms at clock `t`, or null for an unreadable `ps`;
 * `boundAt` is when the port starts answering.
 */
async function boot(opts: {
  cpuAt: (t: number) => number | null;
  untilMs: number;
  boundAt?: number;
  withProgress?: boolean;
}) {
  let clock = 0;
  const restarts: number[] = [];
  const lines: string[] = [];
  const dog = createHealthWatchdog({
    probe: async () => ({
      verdict: (opts.boundAt !== undefined && clock >= opts.boundAt
        ? 'answering'
        : 'not-listening') as HealthVerdict,
    }),
    maxFails: 2,
    ledger: memoryLedger(),
    policy: { max: 3, windowMs: 60 * MIN },
    now: () => clock,
    log: (l) => lines.push(l),
    restart: () => restarts.push(clock),
    label: ':8796',
    firstBindGraceMs: GRACE,
    ...(opts.withProgress === false ? {} : { bootProgress: async () => opts.cpuAt(clock) }),
  });
  const outcomes: string[] = [];
  while (clock < opts.untilMs && restarts.length === 0) {
    clock += TICK;
    outcomes.push(await dog.tick());
  }
  return { restarts, lines, outcomes };
}

/** A loaded host: the child gets about 2s of CPU per 30s. */
const slow = (t: number) => Math.round(t / 15);

describe('a slow first bind is not killed while the child makes progress', () => {
  it('a 20-minute boot that keeps using CPU binds with no restart', async () => {
    const { restarts, outcomes } = await boot({
      cpuAt: slow,
      untilMs: 25 * MIN,
      boundAt: 20 * MIN,
    });
    expect(restarts).toEqual([]);
    expect(outcomes.at(-1)).toBe('ok');
    expect(outcomes.filter((o) => o === 'booting')).toHaveLength(20 * 2 - 1);
  });

  it('CONTROL: the same boot without a progress reading is killed at the grace', async () => {
    const { restarts } = await boot({
      cpuAt: slow,
      untilMs: 25 * MIN,
      boundAt: 20 * MIN,
      withProgress: false,
    });
    expect(restarts).toEqual([GRACE + TICK]);
  });

  it('names the CPU it saw when it lets a boot run past the grace', async () => {
    const { lines } = await boot({ cpuAt: slow, untilMs: GRACE + TICK });
    expect(lines.at(-1)).toContain('2.0s of CPU since the last check');
    expect(lines.at(-1)).toContain('not restarting');
  });

  it('a stall between two bursts does not add up to a restart', async () => {
    // Flat for one tick in every three: the count goes back to zero each time.
    const bursty = (t: number) => {
      const n = Math.floor(t / TICK);
      return 2000 * (n - Math.floor(n / 3));
    };
    const { restarts } = await boot({ cpuAt: bursty, untilMs: 30 * MIN });
    expect(restarts).toEqual([]);
  });
});

describe('a hung first bind is still restarted', () => {
  it('a boot whose CPU stops at 10 minutes is restarted two ticks later', async () => {
    const stalled = (t: number) => slow(Math.min(t, 10 * MIN));
    const { restarts, lines } = await boot({ cpuAt: stalled, untilMs: 60 * MIN });
    // The tick at 10:30 reads 0ms gained (1/2); 11:00 is the second.
    expect(restarts).toEqual([10 * MIN + 2 * TICK]);
    expect(lines.at(-2)).toContain('CPU gained since the last check: 0ms');
    expect(lines.at(-1)).toContain('never bound');
  });

  it('a boot that never uses CPU is restarted when the grace runs out, as before', async () => {
    const { restarts } = await boot({ cpuAt: () => 1200, untilMs: 60 * MIN });
    expect(restarts).toEqual([GRACE + TICK]);
  });

  it('an unreadable ps counts as no progress', async () => {
    const { restarts, lines } = await boot({ cpuAt: () => null, untilMs: 60 * MIN });
    expect(restarts).toEqual([GRACE + TICK]);
    expect(lines.at(-2)).toContain('unread');
  });

  it('a child that spins forever is restarted at the ceiling', async () => {
    const { restarts } = await boot({
      cpuAt: (t) => t,
      untilMs: 2 * FIRST_BIND_PROGRESS_CEILING_MS,
    });
    expect(restarts).toHaveLength(1);
    expect(restarts[0]).toBeGreaterThanOrEqual(FIRST_BIND_PROGRESS_CEILING_MS);
    expect(restarts[0]).toBeLessThanOrEqual(FIRST_BIND_PROGRESS_CEILING_MS + 2 * TICK);
  });

  it('with the grace off, a CPU reading changes nothing and ps is never run', async () => {
    let clock = 0;
    let reads = 0;
    const restarts: number[] = [];
    const dog = createHealthWatchdog({
      probe: async () => ({ verdict: 'not-listening' }),
      maxFails: 2,
      ledger: memoryLedger(),
      now: () => clock,
      log: () => {},
      restart: () => restarts.push(clock),
      label: ':8796',
      firstBindGraceMs: 0,
      bootProgress: async () => {
        reads += 1;
        return slow(clock);
      },
    });
    for (let i = 0; i < 3; i++) {
      clock += TICK;
      await dog.tick();
    }
    expect(restarts).toEqual([2 * TICK]);
    expect(reads).toBe(0);
  });

  it('a probe with no socket between two CPU readings neither counts nor breaks the comparison', async () => {
    // Past the grace: not-listening, inconclusive, not-listening, repeating.
    const run = async (cpuAt: (t: number) => number) => {
      let clock = 0;
      const restarts: number[] = [];
      const outcomes: string[] = [];
      const dog = createHealthWatchdog({
        probe: async () => ({
          verdict: (clock > GRACE && (clock / TICK) % 2 === 1
            ? 'inconclusive'
            : 'not-listening') as HealthVerdict,
        }),
        maxFails: 2,
        ledger: memoryLedger(),
        now: () => clock,
        log: () => {},
        restart: () => restarts.push(clock),
        label: ':8796',
        firstBindGraceMs: GRACE,
        bootProgress: async () => cpuAt(clock),
      });
      while (clock < 20 * MIN && restarts.length === 0) {
        clock += TICK;
        outcomes.push(await dog.tick());
      }
      return { restarts, outcomes };
    };
    const moving = await run(slow);
    expect(moving.restarts).toEqual([]);
    expect(moving.outcomes).toContain('wait');
    // CONTROL: flat CPU across the same pattern restarts on the second counted probe.
    const flat = await run((t) => slow(Math.min(t, GRACE - TICK)));
    expect(flat.restarts).toEqual([GRACE + 2 * TICK]);
  });

  it('a server that bound and then lost its port gets no progress pass', async () => {
    let clock = 0;
    const restarts: number[] = [];
    const dog = createHealthWatchdog({
      probe: async () => ({ verdict: clock <= TICK ? 'answering' : 'not-listening' }),
      maxFails: 2,
      ledger: memoryLedger(),
      now: () => clock,
      log: () => {},
      restart: () => restarts.push(clock),
      label: ':8796',
      firstBindGraceMs: GRACE,
      bootProgress: async () => slow(clock),
    });
    for (let i = 0; i < 4; i++) {
      clock += TICK;
      await dog.tick();
    }
    expect(restarts).toEqual([3 * TICK]);
  });
});

describe('reading the CPU', () => {
  it('parses macOS and Linux ps time formats', () => {
    expect(parseCpuTime('0:01.23')).toBe(1230);
    expect(parseCpuTime('  12:34.50\n')).toBe(754_500);
    expect(parseCpuTime('1:02:03.04')).toBe(3_723_040);
    expect(parseCpuTime('00:00:07')).toBe(7000);
    expect(parseCpuTime('2-01:00:00')).toBe(49 * 3_600_000);
    expect(parseCpuTime('')).toBeNull();
    expect(parseCpuTime('n/a')).toBeNull();
  });

  it('reads this process through the real ps', async () => {
    const read = childCpuTime(process.pid, spawnCommand);
    const ms = await read();
    expect(typeof ms).toBe('number');
    expect(ms as number).toBeGreaterThanOrEqual(0);
  });

  it('reads null for a pid that is gone and for no pid', async () => {
    // A positive control is the case above; pid 2^22 is past macOS and Linux pid_max defaults.
    expect(await childCpuTime(4_194_304, spawnCommand)()).toBeNull();
    expect(await childCpuTime(undefined, spawnCommand)()).toBeNull();
  });

  it('compares each reading with the one before, and a throw is unread', async () => {
    const samples: Array<number | null | 'throw'> = [100, 700, 900, 'throw', 2000, 2600];
    const p = createBootProgress(async () => {
      const s = samples.shift();
      if (s === 'throw') throw new Error('ps vanished');
      return s ?? null;
    }, 500);
    const got = [];
    for (let i = 0; i < 6; i++) got.push(await p.read());
    expect(got.map((r) => r.advanced)).toEqual([false, true, false, false, false, true]);
    expect(got.map((r) => r.gainedMs)).toEqual([null, 600, 200, null, null, 600]);
  });
});
