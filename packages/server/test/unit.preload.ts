/**
 * Two traps on a `bun test` run, each off until the runner names a log for it.
 *
 * `CW_UNIT_STARTS_LOG` — the fast lane (`scripts/test-unit.ts`). Starting a
 * program throws, and a line naming the test file and the program goes to the
 * log. The throw is not enough by itself: `spawnSync` hands a thrown error
 * back as `result.error`, and server code reads that as "git is not
 * installed" and carries on, so a test could pass having tested the fallback.
 * The runner fails on any line in the log. `CW_UNIT_STARTS=record` logs and
 * lets the program run, which is how the runner's `--record` learns them.
 *
 * `CW_TEST_NO_BOARD` — the ordinary server run. It names a JSON list of the
 * files `scripts/server-core-mode.ts` leaves out of the core-mode run because
 * they cannot reach `createServer`. If one of them starts a server after all,
 * the core run is missing a test it should have, so `Bun.serve` throws there
 * and the line goes to `<that path>.log`.
 *
 * `CW_UNIT_TIMES` — each file's wall and CPU time, its imports included,
 * written when the process ends, with the most memory the process held at the
 * end of any test. The lane packs its processes from these.
 *
 * `Bun.main` is the test file that is running, also inside a callback the
 * server made (measured on Bun 1.3.10). Every start goes through `Bun.spawn`
 * or `Bun.spawnSync`: `node:child_process` is built on them in Bun.
 */
import { afterAll, afterEach } from 'bun:test';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';

const REPO = resolve(import.meta.dir, '../../..');
const runningFile = (): string => relative(REPO, Bun.main);

/** The program a `Bun.spawn` or `Bun.$` call was asked to run. */
function programOf(args: readonly unknown[]): string {
  const first = args[0] as { cmd?: unknown; raw?: readonly string[] } | undefined;
  const cmd = Array.isArray(first) ? first : first?.cmd;
  // A `Bun.$` template arrives as its literal pieces, so the first is split.
  const word = String(Array.isArray(cmd) ? cmd[0] : cmd)
    .trim()
    .split(/\s+/)[0];
  return word?.split('/').at(-1) || 'unknown';
}

/** The repo's own calls that led here, innermost first: `files/git.ts:40 < …`. */
function callers(): string {
  const at = /packages\/([^\s()]+\.ts:\d+)/g;
  return [...(new Error().stack ?? '').matchAll(at)]
    .map((m) => m[1] ?? '')
    .filter((f) => !f.includes('unit.preload.ts'))
    .slice(0, 4)
    .join(' < ');
}

/** Make `Bun[name]` run `before`, which may throw, ahead of every call. */
function intercept(
  name: 'spawn' | 'spawnSync' | '$' | 'serve',
  before: (args: readonly unknown[]) => void,
): void {
  const bun = Bun as unknown as Record<string, (...args: unknown[]) => unknown>;
  const real = bun[name];
  if (real === undefined) throw new Error(`Bun.${name} is gone; this trap would catch nothing`);
  bun[name] = new Proxy(real, {
    apply(target, self, args: unknown[]) {
      before(args);
      return Reflect.apply(target, self, args);
    },
  });
}

const startsLog = process.env.CW_UNIT_STARTS_LOG;
if (startsLog) {
  const record = process.env.CW_UNIT_STARTS === 'record';
  const onStart = (args: readonly unknown[]): void => {
    const file = runningFile();
    const program = programOf(args);
    appendFileSync(startsLog, `${JSON.stringify({ file, program, from: callers() })}\n`);
    if (record) return;
    throw new Error(
      `${file} started "${program}". The fast lane starts no programs; see scripts/test-unit.ts.`,
    );
  };
  for (const name of ['spawn', 'spawnSync', '$'] as const) intercept(name, onStart);
}

const noBoard = process.env.CW_TEST_NO_BOARD;
if (noBoard) {
  const files = new Set(JSON.parse(readFileSync(noBoard, 'utf8')) as string[]);
  intercept('serve', () => {
    const file = runningFile();
    if (!files.has(file)) return;
    if (!(new Error().stack ?? '').includes('/packages/server/src/server.ts')) return;
    appendFileSync(`${noBoard}.log`, `${file}\n`);
    throw new Error(
      `${file} started a server, and scripts/server-core-mode.ts leaves it out of the core-mode run because nothing it loads can.`,
    );
  });
}

const times = process.env.CW_UNIT_TIMES;
if (times) {
  const spent = new Map<string, { wall: number; cpu: number }>();
  const cpuNow = (): number => {
    const { user, system } = process.cpuUsage();
    return (user + system) / 1000;
  };
  let peakMb = 0;
  let last = { wall: performance.now(), cpu: cpuNow() };
  // What passed since the previous test ended is charged to the file that
  // just ended one, so a file's imports and its first hooks are its own.
  afterEach(() => {
    const file = runningFile();
    const now = { wall: performance.now(), cpu: cpuNow() };
    const sum = spent.get(file) ?? { wall: 0, cpu: 0 };
    sum.wall += now.wall - last.wall;
    sum.cpu += now.cpu - last.cpu;
    spent.set(file, sum);
    last = now;
    peakMb = Math.max(peakMb, process.memoryUsage().rss / 1024 / 1024);
  });
  afterAll(() =>
    writeFileSync(times, JSON.stringify({ peakMb, files: Object.fromEntries(spent) })),
  );
}
