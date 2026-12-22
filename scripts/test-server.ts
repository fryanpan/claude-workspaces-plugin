#!/usr/bin/env bun
/**
 * `bun run test:server` — the server suite, run across several bun processes.
 *
 * WHY THIS EXISTS. `bun test packages/server/test` is one process running 412
 * files one after another: 175 seconds of wall clock for 61 seconds of CPU.
 * Two thirds of that is the suite waiting — on debounce timers, on fs.watch,
 * on SSE round trips — with nothing to run. Waiting parallelises for free, so
 * the same work across four processes finishes in about a minute, and the CI
 * verdict a person is waiting on gets three minutes shorter.
 *
 * WHAT IT DOES NOT CHANGE. The set of files is the same set `bun test` would
 * have found: this walks the directory, so a test file that is not committed
 * yet still runs. (`git ls-files` would not have seen it — that is the hole
 * `coverage` and `test:audit` are documented to have, and it is not repeated
 * here.) Every worker's output is printed in full, grouped by the chunk that
 * produced it, and the run fails if ANY worker did. Nothing is summarised
 * away: a failure prints exactly what bun printed, and the footer names the
 * chunk to re-run.
 *
 *   bun run test:server                      the whole suite
 *   bun run test:server --jobs 1             one process at a time
 *   bun run test:server board doc            only files matching a substring
 *   bun run test:server --coverage --coverage-dir .coverage/server
 *   bun run test:server --shard 2/3          this third of the files only
 *   bun run test:server --core               every test board on the collab core
 *                                            (scripts/server-core-mode.ts)
 *   bun run test:server --chunk-timeout 120  kill a chunk still running after 120s
 *
 * THE CHUNK DEADLINE. A chunk still running after `--chunk-timeout` seconds
 * (default CHUNK_TIMEOUT_S, or CW_TEST_CHUNK_TIMEOUT) is killed with every
 * process it started, its files and whatever it had printed are written out,
 * and the run fails. Without it one hung file held a CI job for six hours and
 * the log could not say which file. Each chunk runs in its own process group,
 * so an interrupt to this runner kills the running chunks and names their
 * files the same way (SIGINT, SIGTERM, SIGHUP).
 *
 * SHARDING vs JOBS. `--jobs` splits across processes on THIS machine and is
 * how the wall clock comes down. `--shard i/n` takes a slice of the files and
 * is for splitting across machines. CI uses both: three runners, each taking
 * `--shard i/3` and running it across `--jobs 8`. The shards are balanced on
 * the measured times in `scripts/server-durations.json`.
 *
 * COVERAGE. Each CHUNK writes its own lcov — not each worker: bun rewrites
 * `<coverage-dir>/lcov.info` on every run, so a worker pointed at one
 * directory keeps only its last chunk, which is a coverage number quietly
 * measured from a fraction of the suite. They are merged into
 * `<dir>/lcov.info` at the end, as ONE record per file: the union of the
 * lines every chunk reported for it, each at its highest hit count. That is
 * exactly what `scripts/coverage.ts` computes from the records anyway — it
 * takes the MAXIMUM hit count across records for a line — so a line covered
 * in any worker is covered, and a file no worker loaded is still absent,
 * which is what makes it count as zero rather than disappear from the
 * denominator.
 *
 * One record per file rather than the chunks concatenated, because every
 * chunk reports every file it loaded: CI's shard of ~50 chunks wrote 58,341
 * records for 1,155 files, a 76 MB lcov per shard. That was uploaded,
 * downloaded and parsed on the path every CI verdict waits for. Merged, it is
 * about 1.6 MB and parses to the same numbers.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type ModuleGraph, diskTree, moduleGraph } from './module-graph.ts';
import { killGroup, runWithDeadline } from './run-with-deadline.ts';
import { CORE_MODE_ENV, boardlessFiles, coreModeFiles } from './server-core-mode.ts';
import { loadServerDurations, packLists, serverShard, serverWeight } from './server-durations.ts';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const SUITE_DIR = 'packages/server/test';

/**
 * What bun test treats as a test file. Mirrors its documented pattern —
 * `*.test.*`, `*_test.*`, `*.spec.*`, `*_spec.*` over js/jsx/ts/tsx/mjs/cjs —
 * so this enumerator and bun's own discovery agree on the same directory.
 */
export const TEST_FILE = /(?:\.|_)(?:test|spec)\.(?:[cm]?[jt]sx?)$/;

/** Every test file under `dir`, repo-relative, sorted. Filesystem, not git. */
export function discover(root: string, dir: string): string[] {
  const out: string[] = [];
  const walk = (rel: string): void => {
    for (const entry of readdirSync(join(root, rel), { withFileTypes: true })) {
      const child = `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile() && TEST_FILE.test(entry.name)) out.push(child);
    }
  };
  walk(dir);
  return out.sort();
}

/**
 * Deterministic interleave, so neighbouring filenames do not land in one
 * chunk. Alphabetical order clusters a subsystem's slow files together —
 * every `sse-*.test.ts` is adjacent, and they are the slowest files here.
 */
export function interleave(files: string[]): string[] {
  const keyed = files.map((f) => {
    let h = 2166136261;
    for (let i = 0; i < f.length; i++) h = Math.imul(h ^ f.charCodeAt(i), 16777619);
    return { f, h: h >>> 0 };
  });
  keyed.sort((a, b) => a.h - b.h || (a.f < b.f ? -1 : 1));
  return keyed.map((k) => k.f);
}

/** Lists a process works through, so one bad estimate does not hold a worker. */
const LISTS_PER_JOB = 2;
/** With one or two jobs, still enough lists that none holds half the suite. */
const MIN_LISTS = 8;

/**
 * The chunks, decided BEFORE any of them runs, heaviest first.
 *
 * Each chunk is its own bun process and pays for loading the server again
 * (0.46s of CPU on this Mac), so there are few: two per job, packed to equal
 * weight from the duration table. This used to be guided self-scheduling, big
 * chunks shrinking to single files, which needed no table and started 78
 * processes in a CI shard.
 *
 * Which worker picks a chunk up still depends on when it finishes the last
 * one; which files are in a chunk must not. Deciding the split as workers
 * grab from a shared cursor would have made the grouping depend on machine
 * speed, so the same commit would run its tests in different company on two
 * runs — and a file that only passes beside (or apart from) another would
 * fail intermittently, with nothing in the run to say why.
 *
 * A file in `alone` gets a process to itself (`pipeFiles`).
 */
export function planChunks(
  files: readonly string[],
  jobs: number,
  weight: (file: string) => number = () => 1,
  alone: ReadonlySet<string> = new Set(),
): string[][] {
  const shared = files.filter((f) => !alone.has(f));
  const lists = packLists(shared, Math.max(MIN_LISTS, jobs * LISTS_PER_JOB), weight);
  return [...lists, ...files.filter((f) => alone.has(f)).map((f) => [f])];
}

/**
 * The tests that read a named pipe nobody writes to (`test/fifo.ts`).
 *
 * One of those can leave a thread of its process's file pool parked, and what
 * runs next there pays: `park-reason.test.ts` ahead of `component-build.test.ts`
 * hangs `Bun.build` every time (CI run 50308707415: 4 of 4, and 0 of 33 beside
 * anything else or alone).
 */
export function pipeFiles(graph: ModuleGraph, files: readonly string[]): Set<string> {
  const reach = graph.dependents([`${SUITE_DIR}/fifo.ts`], files);
  return new Set(files.filter((f) => reach.has(f)));
}

/**
 * Seconds a chunk may run before it is killed. The slowest healthy chunk in
 * CI shard 3 of run 47870089846 took 58.6s (20 files, under coverage, eight
 * processes on one runner); locally `--jobs 1` makes the first chunk half the
 * suite, about 90s. Ten minutes is ten times the first and still turns a
 * six-hour hang into a red run with the files named.
 */
export const CHUNK_TIMEOUT_S = 600;

export interface ChunkResult {
  files: string[];
  exitCode: number;
  output: string;
  ms: number;
  timedOut: boolean;
}

/**
 * What to print for a chunk that did not finish: which files it held, then
 * whatever it had written. bun prints each file's results as it finishes it,
 * so the hung file is one of those the partial output does not name.
 */
export function unfinishedReport(files: string[], output: string, why: string): string {
  const lines = [
    '',
    `⏱  chunk did not finish: ${why}. Its process group was killed.`,
    `   It held ${files.length} file(s):`,
    ...files.map((f) => `     ${f}`),
    output.trim() === ''
      ? '   It printed nothing before it was killed.'
      : '   Its output up to the kill follows.',
    '',
  ];
  return `${lines.join('\n')}${output}${output.endsWith('\n') || output === '' ? '' : '\n'}`;
}

/**
 * Print `text` and wait until it has left this process. A pipe takes 64KB at
 * once and `process.exit` drops the rest, so the last chunk to finish used to
 * lose the end of its output, its failures included.
 */
export function printWhole(text: string): Promise<void> {
  return new Promise((done) => {
    process.stdout.write(text, () => done());
  });
}

/** Flags that swallow the argument after them, when written apart from it. */
const TAKES_VALUE = new Set(['--jobs', '--shard', '--coverage-dir', '--chunk-timeout']);

/**
 * The positional arguments: substring filters over the file list, as
 * `bun test packages/server/test board` filters.
 *
 * Only the flags that TAKE a value swallow the argument after them.
 * `--coverage` and `--bail` do not, and treating them as if they did ate the
 * filter in `bun run test:server --coverage board`.
 */
export function filterArgs(argv: string[]): string[] {
  return argv.filter((a, i) => {
    if (a.startsWith('--')) return false;
    const prev = argv[i - 1];
    return !(prev !== undefined && TAKES_VALUE.has(prev));
  });
}

function flagValue(argv: string[], name: string): string | undefined {
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const i = argv.indexOf(name);
  return i === -1 ? undefined : argv[i + 1];
}

/**
 * Lcov texts as one record per file: every `DA:` line any of them reported,
 * at its highest hit count. Only `SF:` and `DA:` survive — they are all
 * `scripts/coverage.ts` reads — plus the `LF:`/`LH:` totals of what was kept.
 */
export function compactLcov(texts: readonly string[]): string {
  const files = new Map<string, Map<number, number>>();
  for (const text of texts) {
    let lines: Map<number, number> | undefined;
    for (const raw of text.split('\n')) {
      const line = raw.trim();
      if (line.startsWith('SF:')) {
        const file = line.slice(3);
        lines = files.get(file);
        if (!lines) {
          lines = new Map();
          files.set(file, lines);
        }
      } else if (line.startsWith('DA:') && lines) {
        const [n, hits] = line.slice(3).split(',');
        const num = Number(n);
        if (!Number.isFinite(num)) continue;
        lines.set(num, Math.max(lines.get(num) ?? 0, Number(hits) || 0));
      } else if (line === 'end_of_record') {
        lines = undefined;
      }
    }
  }
  const out: string[] = [];
  for (const [file, lines] of files) {
    out.push(`SF:${file}`);
    let hit = 0;
    for (const n of [...lines.keys()].sort((a, b) => a - b)) {
      const count = lines.get(n) ?? 0;
      if (count > 0) hit++;
      out.push(`DA:${n},${count}`);
    }
    out.push(`LF:${lines.size}`, `LH:${hit}`, 'end_of_record');
  }
  return out.length === 0 ? '' : `${out.join('\n')}\n`;
}

/** Merge every chunk's lcov into one. See the header for why that is sound. */
export function mergeLcov(dirs: string[], outDir: string): number {
  const parts: string[] = [];
  for (const dir of dirs) {
    const p = join(dir, 'lcov.info');
    if (existsSync(p)) parts.push(readFileSync(p, 'utf8'));
  }
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'lcov.info'), compactLcov(parts));
  return parts.length;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const jobsFlag = flagValue(argv, '--jobs') ?? process.env.CW_TEST_JOBS;
  const jobs = Math.max(1, Number(jobsFlag) || 4);
  const shard = flagValue(argv, '--shard');
  const coverage = argv.includes('--coverage');
  const coverageDir = flagValue(argv, '--coverage-dir');
  const bail = argv.includes('--bail');
  const core = argv.includes('--core');
  const timeoutFlag = flagValue(argv, '--chunk-timeout') ?? process.env.CW_TEST_CHUNK_TIMEOUT;
  // Capped at a day: past ~24.8 days setTimeout overflows and fires at once.
  const chunkTimeoutS =
    Number(timeoutFlag) > 0 ? Math.min(Number(timeoutFlag), 86_400) : CHUNK_TIMEOUT_S;

  const filters = filterArgs(argv);

  const durations = loadServerDurations();
  const all = discover(REPO_ROOT, SUITE_DIR);
  let files = interleave(all);
  if (filters.length > 0) files = files.filter((f) => filters.some((s) => f.includes(s)));
  const graph = moduleGraph(diskTree(REPO_ROOT));
  const boardless = boardlessFiles(graph, all);
  if (core) {
    files = coreModeFiles(files, boardless);
    console.log('CORE MODE: every test board on the collab core (CW_COLLAB_CORE_DEFAULT=on).');
    console.log(
      `  left out: ${boardless.length} file(s) that cannot reach createServer, where the switch is read`,
    );
    console.log('');
  } else if (process.env.CW_COLLAB_CORE_DEFAULT === 'off') {
    console.log('OLD PATH: test boards off the collab core (CW_COLLAB_CORE_DEFAULT=off).\n');
  }
  if (shard) {
    const [i, n] = shard.split('/').map(Number);
    if (!i || !n || i < 1 || i > n) {
      console.error(`--shard wants i/n with 1 <= i <= n; got ${shard}`);
      process.exit(2);
    }
    // Balanced on measured time, not every other file: why, scripts/server-durations.ts.
    files = serverShard(files, i, n, durations);
  }
  if (files.length === 0) {
    console.error(
      `no test files under ${SUITE_DIR}${filters.length ? ` matching ${filters.join(', ')}` : ''}`,
    );
    process.exit(1);
  }

  // `bun test --coverage` writes to `coverage/` by default, and every chunk
  // would write over the last one there. So --coverage always gets a root of
  // its own to spread chunks under, named or not.
  const covRoot = coverage ? resolve(REPO_ROOT, coverageDir ?? 'coverage') : null;
  if (covRoot) rmSync(covRoot, { recursive: true, force: true });

  const label = `${files.length} file(s) across ${jobs} process(es)`;
  console.log(`${SUITE_DIR} — ${label}${shard ? ` (shard ${shard})` : ''}\n`);

  const plan = planChunks(files, jobs, serverWeight(durations), pipeFiles(graph, all));
  // The check behind core mode's left-out files: this run has them all, and
  // one that starts a server here fails (unit.preload.ts, CW_TEST_NO_BOARD).
  const checkDir = core ? null : mkdtempSync(join(tmpdir(), 'test-server-'));
  const noBoard = checkDir ? join(checkDir, 'no-board.json') : null;
  if (noBoard) writeFileSync(noBoard, JSON.stringify(boardless));
  let next = 0;
  let failed = false;
  const results: ChunkResult[] = [];
  const chunkDirs = covRoot ? plan.map((_, i) => join(covRoot, `chunk-${i + 1}`)) : [];

  // Chunks run in process groups of their own, so a Ctrl-C or the SIGTERM a
  // CI step timeout sends no longer reaches them. Kill them here and say
  // which files each one held, so even the backstop names the hung file.
  const running = new Map<string[], { pid: number | undefined; partial: () => string }>();
  const onSignal = (signal: NodeJS.Signals): void => {
    for (const [files, { pid, partial }] of running) {
      killGroup(pid);
      // Synchronous: process.exit below would cut an async pipe write short.
      writeSync(1, unfinishedReport(files, partial(), `this runner got ${signal}`));
    }
    process.exit(1);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  process.once('SIGHUP', onSignal);

  const worker = async (): Promise<void> => {
    for (;;) {
      if (bail && failed) return;
      const index = next++;
      const chunk = plan[index];
      if (chunk === undefined) return;
      const dir = chunkDirs[index] ?? null;
      const args = ['test'];
      if (noBoard) args.push('--preload', './packages/server/test/unit.preload.ts');
      if (coverage) {
        args.push('--coverage', '--coverage-reporter=lcov');
        if (dir) args.push(`--coverage-dir=${dir}`);
      }
      const started = Date.now();
      const run = await runWithDeadline(['bun', ...args, ...chunk], {
        cwd: REPO_ROOT,
        env: core
          ? { ...process.env, ...CORE_MODE_ENV }
          : { ...process.env, CW_TEST_NO_BOARD: noBoard ?? '' },
        deadlineMs: chunkTimeoutS * 1000,
        onSpawn: (child, partial) => running.set(chunk, { pid: child.pid, partial }),
      });
      running.delete(chunk);
      const result: ChunkResult = {
        files: chunk,
        // A chunk the OOM killer stopped exits with no code at all. That is a
        // failure, not a zero — the whole value of this runner is that it
        // cannot report a pass over files that did not finish.
        exitCode: run.exitCode,
        output: run.timedOut
          ? unfinishedReport(chunk, run.output, `still running after ${chunkTimeoutS}s`)
          : run.output,
        ms: Date.now() - started,
        timedOut: run.timedOut,
      };
      results.push(result);
      if (result.exitCode !== 0) failed = true;
      // Flushed whole, when the chunk finishes: four processes writing to one
      // terminal as they go would interleave mid-line and no failure would be
      // attributable to the file that produced it.
      await printWhole(result.output);
    }
  };

  const started = Date.now();
  await Promise.all(Array.from({ length: jobs }, () => worker()));
  const ms = Date.now() - started;

  const bad = results.filter((r) => r.exitCode !== 0);
  const reached =
    noBoard && existsSync(`${noBoard}.log`) ? readFileSync(`${noBoard}.log`, 'utf8') : '';
  if (checkDir) rmSync(checkDir, { recursive: true, force: true });

  if (covRoot) {
    const merged = mergeLcov(chunkDirs, covRoot);
    console.log(
      `\ncoverage: merged ${merged} of ${chunkDirs.length} chunk lcov file(s) into ${relative(REPO_ROOT, covRoot)}/lcov.info`,
    );
    // A short merge means the number would be measured from part of the suite,
    // which is the one way this can be wrong without looking wrong. Only worth
    // saying when nothing else failed: a red chunk (or --bail) explains the
    // missing lcov by itself, and a second error on top of it buries the first.
    if (merged !== chunkDirs.length && bad.length === 0 && !bail) {
      console.error(
        `❌ ${chunkDirs.length - merged} chunk(s) produced no lcov — the coverage number would be measured from part of the suite.`,
      );
      process.exit(1);
    }
  }

  console.log(`\n${'─'.repeat(72)}`);
  console.log(
    `${SUITE_DIR}: ${files.length} file(s), ${plan.length} chunk(s), ${jobs} process(es), ${(ms / 1000).toFixed(1)}s`,
  );
  if (reached !== '') {
    console.log('❌ these started a server, and the core-mode run leaves them out because');
    console.log('   scripts/server-core-mode.ts found no way for them to:');
    for (const f of new Set(reached.split('\n').filter(Boolean))) console.log(`   ${f}`);
    if (bad.length === 0) process.exit(1);
  }
  if (bad.length === 0) {
    console.log('✅ server suite passed.');
    process.exit(0);
  }
  console.log(`❌ ${bad.length} chunk(s) failed. Their output is above, in full.`);
  for (const r of bad) {
    const how = r.timedOut ? `timed out after ${chunkTimeoutS}s` : `exit ${r.exitCode}`;
    console.log(`   ${how}: bun test ${r.files.join(' ')}`);
  }
  process.exit(1);
}

if (import.meta.main) await main();
