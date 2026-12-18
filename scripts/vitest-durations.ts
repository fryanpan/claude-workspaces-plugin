#!/usr/bin/env bun
/**
 * Rewrite `scripts/vitest-durations.json` from CI runs' client shards.
 *
 *   bun run scripts/vitest-durations.ts <run-id> [<run-id> ...]
 *
 * Reads every `client (N)`, `client-browser (N)` and `client-browser-core (N)`
 * job's log with `gh` (read only), takes the per-file time vitest prints for
 * each file, and writes the table `scripts/vitest-shard.ts` balances shards
 * with: `seconds` from the first two, `coreSeconds` from the third, because
 * the core mode's times are its own. A file no longer in the tree is left out.
 * Given
 * several runs, each file's row is its median across them: one run's times
 * carry that run's neighbours and that runner's speed, and a browser file
 * varied by up to a third between runs of the same commit. Refuses a run
 * whose client jobs did not all succeed: a failed or cancelled shard's files
 * would be missing or short, and the next split would be balanced on the
 * wrong numbers.
 *
 * When to run it: when the client shards' durations in a CI run have drifted
 * apart again. A stale table never drops a test; it only makes the split
 * uneven.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { baseProject } from './vitest-isolation.ts';
import { callsBrowserGate } from './vitest-sequencer.ts';
import { DURATIONS_FILE, type Durations } from './vitest-shard.ts';

/**
 * vitest's per-file summary line, after the log's timestamp:
 * `✓  dom  packages/widget/test/x.test.ts (14 tests) 99270ms`. A file whose
 * every case skipped prints no time, and counts as zero.
 */
const FILE_LINE = /^\s*[✓↓×❯]\s+(\S+)\s+(\S+\.test\.tsx?)\s+\(([^)]*)\)(?:\s+([\d.]+)(ms|s))?\s*$/;

/**
 * The colour codes vitest writes even into a CI log. `gh run view --log`
 * prints each ESC as the two characters `^[` when its output is not a
 * terminal, so both spellings are stripped.
 */
const ANSI = new RegExp(`(?:${String.fromCharCode(27)}|\\^\\[)\\[[0-9;]*m`, 'g');

/** `<project>:<path>` → seconds, from one job's log text. */
export function parseDurations(log: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const raw of log.split('\n')) {
    // `gh run view --log` prefixes `<job>\t<step>\t<timestamp> `.
    const line = raw.replace(ANSI, '').replace(/^.*?\d{4}-\d\d-\d\dT[\d:.]+Z ?/, '');
    const m = FILE_LINE.exec(line);
    if (!m) continue;
    const [, project = '', path, , value, unit] = m;
    const seconds = value === undefined ? 0 : unit === 'ms' ? Number(value) / 1000 : Number(value);
    out[`${baseProject(project)}:${path}`] = Math.round(seconds * 10) / 10;
  }
  return out;
}

export function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? (sorted[mid] ?? 0) : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

/** The time three quarters of `values` are at or under. */
export function upperQuartile(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * 0.75) - 1] ?? 0;
}

/**
 * The table, with the default for an unmeasured file taken from the measured
 * ones of its kind. A browser file's is the upper quartile, not the median:
 * guessed too heavy, a new file starts early and costs nothing; guessed too
 * light, it starts last and runs on alone. new-tab-click-browser.test.ts
 * (30-39s, guessed 10) ended two of a run's shards that way.
 */
export function buildTable(
  seconds: Record<string, number>,
  isBrowser: (key: string) => boolean,
): Durations {
  const browser: number[] = [];
  const other: number[] = [];
  for (const [key, s] of Object.entries(seconds)) (isBrowser(key) ? browser : other).push(s);
  return {
    unmeasured: { browser: upperQuartile(browser), other: median(other) },
    seconds: sortKeys(seconds),
  };
}

/** Rows in key order, so a refresh's diff shows only the times that moved. */
function sortKeys(rows: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(rows).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** Each file's median across runs; a file seen in only some runs is the median of those. */
export function mergeRuns(runs: readonly Record<string, number>[]): Record<string, number> {
  const all: Record<string, number[]> = {};
  for (const run of runs) for (const [key, s] of Object.entries(run)) (all[key] ??= []).push(s);
  const out: Record<string, number> = {};
  for (const [key, values] of Object.entries(all)) out[key] = Math.round(median(values) * 10) / 10;
  return out;
}

function gh(args: string[]): string {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
}

/** Which of the table's two columns a job's times belong to, or null for neither. */
export function columnOf(jobName: string): 'seconds' | 'coreSeconds' | null {
  if (jobName.startsWith('client-browser-core')) return 'coreSeconds';
  return jobName.startsWith('client') ? 'seconds' : null;
}

/** The rows whose file `exists`, so a renamed or split file leaves no row behind. */
export function keepExisting(
  rows: Record<string, number>,
  exists: (path: string) => boolean,
): Record<string, number> {
  return Object.fromEntries(
    Object.entries(rows).filter(([key]) => exists(key.slice(key.indexOf(':') + 1))),
  );
}

interface RunTimes {
  seconds: Record<string, number>;
  coreSeconds: Record<string, number>;
}

function readRun(run: string): RunTimes {
  const jobs = JSON.parse(
    gh(['api', `repos/{owner}/{repo}/actions/runs/${run}/jobs?per_page=100`, '--jq', '.jobs']),
  ) as { id: number; name: string; conclusion: string | null }[];
  const client = jobs.filter((j) => columnOf(j.name) !== null);
  const bad = client.filter((j) => j.conclusion !== 'success');
  if (client.length === 0 || bad.length > 0) {
    console.error(
      `run ${run}: ${client.length} client job(s), ${bad.length} not successful — refusing to write a table from it.`,
    );
    process.exit(1);
  }
  const times: RunTimes = { seconds: {}, coreSeconds: {} };
  for (const job of client) {
    const column = columnOf(job.name);
    if (column === null) continue;
    const log = gh(['run', 'view', '--job', String(job.id), '--log']);
    Object.assign(times[column], parseDurations(log));
  }
  return times;
}

function main(): void {
  const runs = process.argv.slice(2);
  if (runs.length === 0 || runs.some((run) => !/^\d+$/.test(run))) {
    console.error('usage: bun run scripts/vitest-durations.ts <run-id> [<run-id> ...]');
    process.exit(2);
  }
  const root = join(import.meta.dirname, '..');
  const inTree = (path: string) => existsSync(join(root, path));
  const read = runs.map(readRun);
  const seconds = keepExisting(mergeRuns(read.map((r) => r.seconds)), inTree);
  const core = keepExisting(mergeRuns(read.map((r) => r.coreSeconds)), inTree);
  const table = buildTable(seconds, (key) =>
    callsBrowserGate(join(root, key.slice(key.indexOf(':') + 1))),
  );
  writeFileSync(
    DURATIONS_FILE,
    `${JSON.stringify({ source: { runs: runs.map(Number) }, ...table, coreSeconds: sortKeys(core) }, null, 2)}\n`,
  );
  console.log(
    `wrote ${Object.keys(table.seconds).length} file(s) from ${runs.length} run(s); ` +
      `unmeasured browser ${table.unmeasured.browser}s, other ${table.unmeasured.other}s.`,
  );
}

if (import.meta.main) main();
