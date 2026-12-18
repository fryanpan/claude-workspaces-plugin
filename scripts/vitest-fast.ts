#!/usr/bin/env bun
/**
 * Every client, core, MCP, script and template unit test, as fast as this
 * machine's cores and free memory allow.
 *
 *   bun scripts/vitest-fast.ts                  every unit file
 *   bun scripts/vitest-fast.ts --changed        only what this branch can affect
 *   bun scripts/vitest-fast.ts --changed HEAD~3 …compared with that commit
 *   bun scripts/vitest-fast.ts board-render     only files matching a substring
 *   bun scripts/vitest-fast.ts --processes 8    say how many workers yourself
 *   bun scripts/vitest-fast.ts --list           what would run, and what is left out
 *
 * The same files, config and workers as `vitest run`, with two caches a second
 * run reads: vite's transformed modules and node's compiled code. They live in
 * a folder named by a hash of everything that shapes them besides the source
 * itself (`cacheFolder`), so a new lockfile or tsconfig starts an empty one.
 *
 * LEFT OUT: the files that drive a real Chrome, counted on every run. CI runs
 * them on every push. The server suite's own command is `scripts/test-unit.ts`.
 *
 * One run at a time on this machine: it takes the verify lane.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { cpus } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { type SourceTree, diskTree, moduleGraph } from './module-graph.ts';
import { affectedTests } from './test-changed.ts';
import { availableMemoryMb, compareRun, parseArgs } from './test-unit.ts';
import { enterLane } from './verify-lane-lock.ts';
import { clientFiles } from './vitest-files.ts';

const REPO_ROOT = join(import.meta.dirname, '..');

/**
 * What one shared worker holds once it has run its share of the files, in MB.
 * A full run peaked near 4.5GB in all with four workers (CI run 50337585029).
 * With ten it peaked at the same, as each ran fewer files, so this errs high.
 */
const WORKER_MB = 850;
/** Vitest's own process, which transforms for all of them. */
const MAIN_MB = 1200;
/** Left for everything else on the machine, production included. */
const RESERVE_MB = 1024;

/** One worker per core, or as many as fit in the memory that is free. At least one. */
export function workerCount(cores: number, availableMb: number, files: number): number {
  const fit = Math.floor((availableMb - RESERVE_MB - MAIN_MB) / WORKER_MB);
  return Math.max(1, Math.min(cores, fit, files));
}

/** Files that shape every test without being imported by one. */
const SHAPES_ALL = [/^vitest\.[\w.-]+\.ts$/, /^scripts\/vitest-(?:files|isolation)\.ts$/];

/**
 * The first changed file that can change any client test, or null.
 * `vitest.setup.ts` also loads the composer's chunk before every file, but a
 * break in that chunk fails the tests that import it, which run anyway.
 */
export function changesEverything(changed: readonly string[]): string | null {
  return changed.find((p) => SHAPES_ALL.some((re) => re.test(p))) ?? null;
}

/** The helper through which some seventy tests install the app's stylesheets. */
const CSS_HARNESS = 'packages/workspaces-app/test/css-harness.ts';

const TEST_FILE = /\.test\.tsx?$/;
const STARTS_PROGRAM = /\b(?:spawn|exec|execFile)(?:Sync)?\(/;

/**
 * The scripts a test hands to another program, as relative paths the module
 * graph can follow: `join(HERE, 'x.ts')` and `'scripts/x.ts'` name a module
 * without a `./`, so the graph would miss what that module imports.
 */
function scriptsStarted(tree: SourceTree, path: string, text: string): string[] {
  if (!TEST_FILE.test(path) || !STARTS_PROGRAM.test(text)) return [];
  const here = dirname(path);
  return [...text.matchAll(/['"`]([\w@-][\w./@-]*\.[cm]?[jt]sx?)['"`]/g)].flatMap(([, name = '']) =>
    [join(here, name), name].filter((p) => tree.has(p)).map((p) => `./${relative(here, p)}`),
  );
}

/**
 * The tree `--changed` is worked out on. A test that finds the repository by
 * its own location and reads it runs on every diff, since nothing says which
 * files it reads. The CSS harness does say: it spells each sheet's name, so a
 * change to a sheet already reaches its tests. Hiding how it finds them keeps
 * its tests out of every other diff. A harness that lists a folder is left as
 * it is. A test that starts a script gains a comment line naming it, which
 * the graph follows as it does an import.
 */
export function namedReads(tree: SourceTree): SourceTree {
  return {
    has: (p) => tree.has(p),
    read: (p) => {
      const text = tree.read(p);
      const started = scriptsStarted(tree, p, text);
      if (started.length > 0) return `${text}\n// ${started.join(' ')}`;
      if (p !== CSS_HARNESS || /\breaddir|\bGlob\(/.test(text)) return text;
      return text.replaceAll('import.meta.dirname', "'.'");
    },
  };
}

/**
 * The files a transformed module depends on besides its own source, which
 * vitest hashes. A cached module holds its imports already resolved, so a
 * package that moves an export would keep the old target without this.
 */
export function shapesCache(files: readonly string[]): string[] {
  const shapes = /(?:^|\/)(?:package|tsconfig[\w.-]*)\.json$|^bun\.lock$|^vitest\.config\.ts$/;
  return files.filter((p) => shapes.test(p)).sort();
}

/** The caches' folder name for these files. `read` gives a file's text, or '' when it is not there. */
export function cacheFolder(
  files: readonly string[],
  read: (path: string) => string,
  nodeVersion: string,
): string {
  const hash = createHash('sha256').update(nodeVersion);
  for (const path of shapesCache(files)) hash.update(`\0${path}\0${read(path)}`);
  return hash.digest('hex').slice(0, 16);
}

/** Vitest's JSON report, the parts read here. */
interface Report {
  numPassedTests: number;
  numFailedTests: number;
  numPendingTests: number;
  testResults: { name: string }[];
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
    git(['diff', '--name-only', '--no-renames', base]),
    git(['ls-files', '--others', '--exclude-standard']),
  ].join('\n');
  return [...new Set(lines.split('\n').filter(Boolean))].sort();
}

function affected(unit: string[], ref: string): string[] {
  const changed = changedFiles(ref);
  console.log(`  changed files ${changed.length}, against ${ref}`);
  const shaped = changesEverything(changed);
  const hit = affectedTests(moduleGraph(namedReads(diskTree(REPO_ROOT))), unit, changed);
  const everything = shaped ? `${shaped} can change any test` : hit.everything;
  if (everything) {
    console.log(`  RUNNING EVERYTHING: ${everything}`);
    return unit;
  }
  console.log(
    `  affected      ${hit.files.length}, with ${hit.readers} that read repository files and run on every diff`,
  );
  return hit.files;
}

function freeMemoryMb(): number {
  const text = existsSync('/proc/meminfo')
    ? readFileSync('/proc/meminfo', 'utf8')
    : (spawnSync('vm_stat', { encoding: 'utf8' }).stdout ?? '');
  return availableMemoryMb(text) ?? Number.POSITIVE_INFINITY;
}

/** This tree's cache folder, with the folders older trees left beside it removed. */
function openCache(): string {
  const home = join(REPO_ROOT, 'node_modules', '.cache', 'cw-vitest');
  const read = (p: string) =>
    existsSync(join(REPO_ROOT, p)) ? readFileSync(join(REPO_ROOT, p), 'utf8') : '';
  const node = spawnSync('node', ['--version'], { encoding: 'utf8' }).stdout ?? '';
  const files = git(['ls-files', '--cached', '--others', '--exclude-standard']).split('\n');
  const name = cacheFolder(files, read, node);
  mkdirSync(join(home, name), { recursive: true });
  for (const other of readdirSync(home)) {
    if (other !== name) rmSync(join(home, other), { recursive: true, force: true });
  }
  return join(home, name);
}

async function main(): Promise<never> {
  const args = parseArgs(
    process.argv.slice(2),
    (s) =>
      spawnSync('git', ['rev-parse', '-q', '--verify', `${s}^{commit}`], { cwd: REPO_ROOT })
        .status === 0,
  );
  if (args.record || (args.processes?.length ?? 1) !== 1) {
    throw new Error('--record and --sweep belong to scripts/test-unit.ts');
  }
  const { unit, browser } = clientFiles(REPO_ROOT);
  console.log(`vitest: ${unit.length} unit files; ${browser.length} drive Chrome and run in CI`);

  let files = args.changed === null ? unit : affected(unit, args.changed);
  if (args.filters.length > 0) {
    files = files.filter((f) => args.filters.some((s) => f.includes(s)));
  }
  if (args.list) {
    for (const f of files) console.log(`in       ${f}`);
    for (const f of browser) console.log(`browser  ${f}`);
    process.exit(0);
  }
  if (files.length === 0) {
    // An empty diff affects nothing; a name that matches nothing is a typo.
    const typo = args.filters.length > 0;
    console.log(typo ? `no unit file matches ${args.filters.join(', ')}` : '\nnothing to run.');
    process.exit(typo ? 1 : 0);
  }

  const finish = await enterLane(REPO_ROOT, ['test:vitest']);
  const memory = freeMemoryMb();
  const workers = args.processes?.[0] ?? workerCount(cpus().length, memory, files.length);
  console.log(`  ${cpus().length} cores, ${memory}MB of memory free: ${workers} workers\n`);

  const cache = openCache();
  const report = join(cache, 'report.json');
  rmSync(report, { force: true });
  const { CW_BROWSER_TESTS: _noBrowsers, ...env } = process.env;
  const started = Date.now();
  const run = Bun.spawn(
    [
      'node',
      'node_modules/vitest/vitest.mjs',
      'run',
      // One shard of one: the sequencer drops the browser files from a shard.
      '--shard=1/1',
      `--maxWorkers=${workers}`,
      '--experimental.fsModuleCache',
      `--experimental.fsModuleCachePath=${join(cache, 'modules')}`,
      '--reporter=dot',
      '--reporter=json',
      `--outputFile.json=${report}`,
      '--silent=passed-only',
      ...(files.length === unit.length ? [] : files),
    ],
    {
      cwd: REPO_ROOT,
      env: { ...env, CW_VITEST_KIND: 'unit', NODE_COMPILE_CACHE: join(cache, 'compiled') },
      stdio: ['ignore', 'inherit', 'inherit'],
    },
  );
  const exitCode = await run.exited;
  const wall = (Date.now() - started) / 1000;
  const cpu = Number(run.resourceUsage()?.cpuTime.total ?? 0) / 1e6;

  const problems: string[] = [];
  if (exitCode !== 0) problems.push(`vitest exited ${exitCode}`);
  if (!existsSync(report)) problems.push('vitest wrote no report');
  else {
    const told = JSON.parse(readFileSync(report, 'utf8')) as Report;
    const ran = told.testResults.map((r) => relative(REPO_ROOT, r.name));
    const { missing } = compareRun(files, ran);
    if (missing.length > 0) problems.push(`listed and not run: ${missing.join(', ')}`);
    console.log(
      `\n${ran.length} files, ${told.numPassedTests} pass, ${told.numPendingTests} skip, ${told.numFailedTests} fail, ` +
        `wall ${wall.toFixed(1)}s, cpu ${cpu.toFixed(1)}s, ${workers} workers, caches ${basename(cache)}`,
    );
  }
  for (const p of problems) console.log(`❌ ${p}`);
  if (problems.length === 0) console.log('✅ the client unit tests passed.');
  return finish(problems.length === 0 ? 0 : 1);
}

if (import.meta.main) await main();
