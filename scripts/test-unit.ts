#!/usr/bin/env bun
/**
 * The fast lane: every server test that starts no other program, in as few
 * bun processes as memory allows, a fixed number at a time.
 *
 *   bun scripts/test-unit.ts                  every file that qualifies
 *   bun scripts/test-unit.ts --changed        only what this branch can affect
 *   bun scripts/test-unit.ts --changed HEAD~3 …compared with that commit
 *   bun scripts/test-unit.ts board doc        only files matching a substring
 *   bun scripts/test-unit.ts --processes 16   more processes than cores is fine
 *   bun scripts/test-unit.ts --sweep 4,8,16   the same run at each count, compared
 *   bun scripts/test-unit.ts --list           what is in, what is out and why
 *   bun scripts/test-unit.ts --record [name]  rewrite unit-durations.json's rows
 *
 * WHAT QUALIFIES is `scripts/test-tiers.ts`: real servers and loopback
 * sockets are in; a test that starts a program, waits on the system's file
 * watcher or drives Chrome is out. CI runs every file on every push either
 * way, so being out of here loses no coverage.
 *
 * WHAT FAILS THE RUN, beyond a failing test: a listed file that did not run,
 * a file that ran unlisted, and a file that started a program (the trap is
 * `packages/server/test/unit.preload.ts`). Wall time never does: a busy
 * machine would turn it red and say nothing about the diff.
 *
 * HOW MANY PROCESSES. One per core, fewer when memory is short. Tests mostly
 * wait, so a higher count can finish sooner: on a 4-core runner 4 took 63s, 8
 * took 46s, 12 took 49s and 16 took 54s (CI run 50304355174). `--sweep` says
 * what it does on the machine at hand. One run at a time on this machine: it
 * takes the verify lane (`scripts/verify-lane-lock.ts`), so it never races a
 * full verify.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import { diskTree, moduleGraph } from './module-graph.ts';
import { packLists } from './server-durations.ts';
import { affectedTests } from './test-changed.ts';
import { REPO_ROOT, SUITE_DIR, discover, printWhole } from './test-server.ts';
import { splitTiers } from './test-tiers.ts';
import { type UnitTable, loadUnitTable, saveUnitTable, unitWeight } from './unit-table.ts';
import { enterLane } from './verify-lane-lock.ts';

/** A process still running after this is killed, and its files are named. */
const DEADLINE_MS = 600_000;
/**
 * A process keeps about 5MB for every file it has run (338 files: 1.6-2.2GB,
 * CI run 50302734706), because bun loads the server afresh for each. So no
 * process is given more than this many; a worker starts another instead, at
 * half a second of CPU each.
 */
const FILES_PER_PROCESS = 60;
/** What one such process holds at its peak, in MB. */
const PROCESS_MB = 600;
/** Left for everything else on the machine, production included. */
const RESERVE_MB = 1024;

/** One per core, or as many as fit in the memory that is free. At least one. */
export function processCount(cores: number, availableMb: number): number {
  const fit = Math.floor((availableMb - RESERVE_MB) / PROCESS_MB);
  return Math.max(1, Math.min(cores, fit));
}

/**
 * Memory a new process can have without pushing others to swap, in MB, from
 * macOS `vm_stat` or Linux `/proc/meminfo`. `os.freemem()` is not it: on a
 * Mac it counts only untouched pages, a few hundred MB on a healthy machine.
 * Null when the text is neither.
 */
export function availableMemoryMb(text: string): number | null {
  const linux = /^MemAvailable:\s+(\d+) kB$/m.exec(text);
  if (linux) return Math.floor(Number(linux[1]) / 1024);
  const page = /page size of (\d+) bytes/.exec(text);
  if (!page) return null;
  let pages = 0;
  for (const name of ['free', 'inactive', 'speculative', 'purgeable']) {
    pages += Number(new RegExp(`^Pages ${name}:\\s+(\\d+)`, 'm').exec(text)?.[1] ?? 0);
  }
  return Math.floor((pages * Number(page[1])) / 1024 / 1024);
}

function readMemory(): number | null {
  if (existsSync('/proc/meminfo')) return availableMemoryMb(readFileSync('/proc/meminfo', 'utf8'));
  return availableMemoryMb(spawnSync('vm_stat', { encoding: 'utf8' }).stdout ?? '');
}

// On GitHub bun opens a log group per file; a saved log shows it as ##[group].
const HEADER = /^(?:::group::|##\[group\])?(packages\/\S+\.(?:test|spec)\.[cm]?[jt]sx?):$/;

export interface Told {
  files: string[];
  pass: number;
  skip: number;
  fail: number;
}

/** What one `bun test` process's output says it ran. */
export function readOutput(output: string): Told {
  const files = new Set<string>();
  const told: Told = { files: [], pass: 0, skip: 0, fail: 0 };
  for (const line of output.split('\n')) {
    const file = HEADER.exec(line)?.[1];
    if (file) files.add(file);
    const n = /^ *(\d+) (pass|skip|fail)$/.exec(line);
    if (n) told[n[2] as 'pass' | 'skip' | 'fail'] += Number(n[1]);
  }
  return { ...told, files: [...files] };
}

/** The difference between what was asked for and what ran. Both empty is right. */
export function compareRun(
  listed: readonly string[],
  ran: readonly string[],
): { missing: string[]; extra: string[] } {
  const a = new Set(listed);
  const b = new Set(ran);
  return { missing: [...a].filter((f) => !b.has(f)), extra: [...b].filter((f) => !a.has(f)) };
}

export interface UnitArgs {
  filters: string[];
  processes: number[] | null;
  changed: string | null;
  list: boolean;
  record: boolean;
}

/** `--changed` takes a commit only when one follows it; names are filters. */
export function parseArgs(argv: readonly string[], isCommit: (s: string) => boolean): UnitArgs {
  const args: UnitArgs = {
    filters: [],
    processes: null,
    changed: null,
    list: false,
    record: false,
  };
  const counts = (s: string | undefined): number[] => {
    const ns = (s ?? '').split(',').map(Number);
    if (ns.some((n) => !Number.isInteger(n) || n < 1)) {
      throw new Error(`a process count is a whole number from 1; got "${s ?? ''}"`);
    }
    return ns;
  };
  for (let i = 0; i < argv.length; i++) {
    const [flag = '', inline] = (argv[i] ?? '').split('=', 2);
    if (flag === '--list') args.list = true;
    else if (flag === '--record') args.record = true;
    else if (flag === '--processes' || flag === '--sweep') {
      args.processes = counts(inline ?? argv[++i]);
    } else if (flag === '--changed') {
      const next = argv[i + 1];
      if (inline !== undefined) args.changed = inline;
      else if (next !== undefined && !next.startsWith('-') && isCommit(next)) {
        args.changed = next;
        i++;
      } else args.changed = 'origin/main';
    } else if (flag.startsWith('-')) throw new Error(`unknown flag ${flag}`);
    else args.filters.push(argv[i] ?? '');
  }
  return args;
}

function git(args: string[]): string {
  const out = spawnSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' });
  if (out.status !== 0) throw new Error(`git ${args.join(' ')}: ${out.stderr}`);
  return out.stdout;
}

/** Committed since the fork point, edited, staged and untracked. */
function changedFiles(ref: string): string[] {
  const base = git(['merge-base', ref, 'HEAD']).trim();
  const lines = [
    // --no-renames: a moved file is a change at both of its paths.
    git(['diff', '--name-only', '--no-renames', base]),
    git(['ls-files', '--others', '--exclude-standard']),
  ].join('\n');
  return [...new Set(lines.split('\n').filter(Boolean))].sort();
}

interface Start {
  file: string;
  program: string;
  /** The repo's own calls that led to it, innermost first. */
  from: string;
}

/** What the preload writes when a process ends. */
interface Times {
  peakMb: number;
  files: Record<string, { wall: number; cpu: number }>;
}

interface ProcessResult {
  listed: string[];
  told: Told;
  exitCode: number;
  timedOut: boolean;
  wallMs: number;
  cpuMs: number;
  peakMb: number;
  starts: Start[];
  times: Times['files'];
}

/** Bun prints no file names when it thinks an agent is reading. */
const QUIETERS = ['CLAUDECODE', 'AGENT', 'REPL_ID'];

async function runProcess(
  files: string[],
  index: number,
  dir: string,
  record: boolean,
): Promise<ProcessResult> {
  const log = join(dir, `starts-${index}.log`);
  const times = join(dir, `times-${index}.json`);
  const env: Record<string, string | undefined> = {
    ...process.env,
    CW_UNIT_STARTS_LOG: log,
    CW_UNIT_STARTS: record ? 'record' : 'throw',
    CW_UNIT_TIMES: times,
  };
  for (const k of QUIETERS) delete env[k];
  const started = performance.now();
  const child = Bun.spawn(
    [process.execPath, 'test', '--preload', './packages/server/test/unit.preload.ts', ...files],
    { cwd: REPO_ROOT, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: DEADLINE_MS },
  );
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const exitCode = await child.exited;
  const wallMs = performance.now() - started;
  const usage = child.resourceUsage();
  // Printed whole and only once it ends, so no two processes' lines mix.
  await printWhole(`${out}${err}`);
  const spent: Times = existsSync(times)
    ? (JSON.parse(readFileSync(times, 'utf8')) as Times)
    : { peakMb: 0, files: {} };
  return {
    listed: files,
    told: readOutput(`${out}\n${err}`),
    exitCode: child.signalCode === null ? exitCode : 1,
    timedOut: wallMs >= DEADLINE_MS,
    wallMs,
    cpuMs: Number(usage?.cpuTime.total ?? 0) / 1000,
    // Its own reading: `usage.maxRSS` is the largest of every child so far.
    peakMb: spent.peakMb,
    starts: existsSync(log)
      ? readFileSync(log, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l) as Start)
      : [],
    times: spent.files,
  };
}

interface LaneRun {
  processes: number;
  results: ProcessResult[];
  wallMs: number;
  problems: string[];
}

/** The same number of lists for every worker, none longer than the limit. */
export function listCount(files: number, processes: number): number {
  return processes * Math.max(1, Math.ceil(files / processes / FILES_PER_PROCESS));
}

async function runLane(
  files: string[],
  processes: number,
  table: UnitTable,
  record: boolean,
): Promise<LaneRun> {
  const lists = packLists(files, listCount(files.length, processes), (f) => unitWeight(table, f));
  const dir = mkdtempSync(join(tmpdir(), 'unit-lane-'));
  try {
    const started = performance.now();
    const results: ProcessResult[] = [];
    let next = 0;
    const worker = async (): Promise<void> => {
      for (let i = next++; i < lists.length; i = next++) {
        results.push(await runProcess(lists[i] ?? [], i, dir, record));
      }
    };
    await Promise.all(Array.from({ length: processes }, worker));
    const wallMs = performance.now() - started;
    return { processes, results, wallMs, problems: problemsOf(results, record) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function problemsOf(results: ProcessResult[], record: boolean): string[] {
  const out: string[] = [];
  for (const [i, r] of results.entries()) {
    const { missing, extra } = compareRun(r.listed, r.told.files);
    for (const f of missing) out.push(`${f} was listed and did not run`);
    for (const f of extra) out.push(`${f} ran and was not listed`);
    if (r.timedOut) out.push(`process ${i + 1} was killed after ${DEADLINE_MS / 1000}s`);
    else if (r.exitCode !== 0) {
      out.push(`process ${i + 1} exited ${r.exitCode}, ${r.told.fail} failed case(s)`);
    }
  }
  if (record) return out;
  const started = new Map(results.flatMap((r) => r.starts).map((s) => [s.file, s.program]));
  for (const [file, program] of started) {
    out.push(
      `${file} started "${program}", and this lane starts no programs. Give it a fake, or move it out with: bun scripts/test-unit.ts --record ${file}`,
    );
  }
  return out;
}

const secs = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;
const sum = (ns: number[]): number => ns.reduce((a, b) => a + b, 0);

function report(run: LaneRun): void {
  console.log(`\n${'─'.repeat(72)}`);
  console.log('process   files    tests     wall      cpu   peak memory');
  for (const [i, r] of run.results.entries()) {
    const cells = [
      String(i + 1).padStart(7),
      String(r.listed.length).padStart(7),
      String(r.told.pass).padStart(8),
      secs(r.wallMs).padStart(8),
      secs(r.cpuMs).padStart(8),
      `${r.peakMb.toFixed(0)}MB`.padStart(13),
    ];
    console.log(cells.join(' '));
  }
  const times = run.results.flatMap((r) => Object.entries(r.times));
  console.log('\nslowest files (wall, cpu):');
  for (const [f, t] of times.sort((a, b) => b[1].wall - a[1].wall).slice(0, 10)) {
    console.log(`  ${secs(t.wall).padStart(6)} ${secs(t.cpu).padStart(6)}  ${f}`);
  }
  const cpu = times.map(([, t]) => t.cpu).sort((a, b) => b - a);
  const top = cpu.slice(0, 50);
  console.log(
    `\ncpu per file: median ${(cpu[Math.floor(cpu.length / 2)] ?? 0).toFixed(0)}ms; ` +
      `the costliest ${top.length} hold ${secs(sum(top))} of ${secs(sum(cpu))}`,
  );
  const calls = new Map<string, Set<string>>();
  for (const s of run.results.flatMap((r) => r.starts)) {
    calls.set(
      `${s.program}  ${s.from}`,
      (calls.get(`${s.program}  ${s.from}`) ?? new Set()).add(s.file),
    );
  }
  if (calls.size > 0) console.log('\nprograms started, by how many files:');
  for (const [a, by] of [...calls].sort((x, y) => y[1].size - x[1].size).slice(0, 20)) {
    console.log(`  ${String(by.size).padStart(5)}  ${a}`);
  }
}

function summary(run: LaneRun): string {
  const cpu = sum(run.results.map((r) => r.cpuMs));
  const told = (k: 'pass' | 'skip' | 'fail'): number => sum(run.results.map((r) => r.told[k]));
  const peak = Math.max(...run.results.map((r) => r.peakMb));
  return (
    `${run.processes} at a time, ${run.results.length} started: ${sum(run.results.map((r) => r.told.files.length))} files, ` +
    `${told('pass')} pass, ${told('skip')} skip, ${told('fail')} fail, ` +
    `wall ${secs(run.wallMs)}, cpu ${secs(cpu)}, peak ${peak.toFixed(0)}MB in one process`
  );
}

/** The rows a recorded run measured, over the rows it did not touch. */
function recorded(table: UnitTable, run: LaneRun): UnitTable {
  const next: UnitTable = { ...table, seconds: { ...table.seconds }, starts: { ...table.starts } };
  for (const r of run.results) {
    for (const f of r.listed) delete next.starts[f];
    for (const [f, t] of Object.entries(r.times)) next.seconds[f] = Math.round(t.wall / 10) / 100;
    for (const s of r.starts) next.starts[s.file] = s.program;
  }
  return next;
}

async function main(): Promise<never> {
  const args = parseArgs(
    process.argv.slice(2),
    (s) =>
      spawnSync('git', ['rev-parse', '-q', '--verify', `${s}^{commit}`], { cwd: REPO_ROOT })
        .status === 0,
  );
  const table = loadUnitTable();
  const graph = moduleGraph(diskTree(REPO_ROOT));
  const tests = discover(REPO_ROOT, SUITE_DIR);
  // A recording run re-tests the recorded starts, so a row can leave the table.
  const { lane, out } = splitTiers(graph, tests, args.record ? {} : table.starts);

  const why = new Map<string, number>();
  for (const o of out) why.set(o.reason, (why.get(o.reason) ?? 0) + 1);
  console.log(`${SUITE_DIR}: ${tests.length} test files`);
  console.log(`  in the lane   ${lane.length}`);
  const reasons = [...why].map(([r, n]) => `${r} ${n}`).join(', ');
  console.log(`  out of it     ${out.length}${reasons ? ` (${reasons})` : ''} — CI runs them`);

  let files = lane;
  if (args.changed !== null) {
    const changed = changedFiles(args.changed);
    const hit = affectedTests(graph, lane, changed);
    files = hit.files;
    console.log(`  changed files ${changed.length}, against ${args.changed}`);
    if (hit.everything) console.log(`  RUNNING EVERYTHING: ${hit.everything}`);
    else {
      console.log(
        `  affected      ${files.length}, with ${hit.readers} that read repository files and run on every diff`,
      );
    }
    const elsewhere = affectedTests(
      graph,
      out.map((o) => o.file),
      changed,
    ).files.length;
    if (elsewhere > 0) console.log(`  also affected, out of the lane: ${elsewhere}`);
  }
  if (args.filters.length > 0) {
    files = files.filter((f) => args.filters.some((s) => f.includes(s)));
  }
  if (args.list) {
    for (const f of files) console.log(`in       ${f}`);
    for (const o of out) console.log(`${o.reason.padEnd(8)} ${o.file}  (${o.because})`);
    process.exit(0);
  }
  if (files.length === 0) {
    // An empty diff affects nothing; a name that matches nothing is a typo.
    const typo = args.filters.length > 0;
    console.log(typo ? `no lane file matches ${args.filters.join(', ')}` : '\nnothing to run.');
    process.exit(typo ? 1 : 0);
  }

  const cores = cpus().length;
  const memory = readMemory();
  const counts = args.processes ?? [processCount(cores, memory ?? Number.POSITIVE_INFINITY)];
  console.log(`  ${cores} cores, ${memory ?? '?'}MB of memory free\n`);

  const finish = await enterLane(REPO_ROOT, ['test:server']);
  const runs: LaneRun[] = [];
  for (const n of counts) {
    const run = await runLane(files, n, table, args.record);
    report(run);
    runs.push(run);
  }
  console.log('');
  for (const run of runs) console.log(summary(run));
  const last = runs.at(-1);
  if (args.record && last) {
    saveUnitTable(recorded(table, last));
    console.log('wrote scripts/unit-durations.json');
  }
  const problems = runs.flatMap((r) => r.problems);
  for (const p of problems) console.log(`❌ ${p}`);
  if (problems.length === 0) console.log('✅ the fast lane passed.');
  return finish(problems.length === 0 ? 0 : 1);
}

if (import.meta.main) await main();
