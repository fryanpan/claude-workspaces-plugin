/**
 * How a vitest run splits its files across CI shards and the order each shard
 * starts them in. Files are split by the measured durations in
 * `scripts/vitest-durations.json` (the reasoning is in `scripts/vitest-shard.ts`).
 *
 * TWO KINDS OF SHARD. `CW_VITEST_KIND=browser` keeps only the files that
 * launch Chrome, and `CW_VITEST_KIND=unit` keeps every other file. Each kind
 * is then split across its own shards. Both kinds run
 * vitest.config.ts's four workers. This file decides which
 * kind a file is; the ordering decides nothing about where it runs. Unset,
 * every file is in the run, as `bun run verify` has it.
 *
 * Why the split exists: with every file in one pool, longest-first started
 * each shard's four heaviest files together, and on a 4-vCPU runner those
 * were four Chrome drivers. That PR's runs failed a browser timing window in
 * 4 of 5 runs, against about 15% on other branches.
 *
 * Locally, where the browser gate is shut and no `--shard` is passed, only the
 * order changes, and the browser files skip their cases whatever their place.
 */
import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { BaseSequencer, type TestSpecification } from 'vitest/node';
import {
  LAUNCHES_CHROME_UNGATED,
  baseProject,
  isAloneProject,
  launchesBrowser,
} from './vitest-isolation.ts';
import {
  type Durations,
  balancedShard,
  loadDurations,
  longestFirst,
  shuffledAfterLong,
  weightOf,
} from './vitest-shard.ts';

/** Does the file at `path` launch a browser through the gate? An unreadable file does not. */
export function callsBrowserGate(path: string, read = (p: string) => readFileSync(p, 'utf8')) {
  try {
    return launchesBrowser('', read(path));
  } catch {
    return false;
  }
}

export type Kind = 'browser' | 'unit';

/** Which shard kind a file belongs to, from its repo-relative path. */
export function kindOf(relPath: string, callsGate: boolean): Kind {
  return callsGate || LAUNCHES_CHROME_UNGATED.includes(relPath) ? 'browser' : 'unit';
}

/** `CW_VITEST_KIND`, or null for every file. Anything else is a typo, and refused. */
export function kindFromEnv(value: string | undefined): Kind | null {
  if (value === undefined || value === '') return null;
  // Probe only: run every file, the browser ones with their cases skipped.
  if (value === 'unit') return null;
  if (value === 'browser') return value;
  throw new Error(`CW_VITEST_KIND must be "browser" or "unit"; got "${value}"`);
}

/** The repo-relative path, forward slashes. */
function relPath(root: string, moduleId: string): string {
  return relative(root, moduleId).split('\\').join('/');
}

/**
 * The table's key for a file: `<project>:<repo-relative path>`, forward
 * slashes. `dom` and `dom-alone` are one project here, so a file keeps its row
 * when it moves between a shared worker and its own.
 */
export function specKey(project: string, root: string, moduleId: string): string {
  return `${baseProject(project)}:${relPath(root, moduleId)}`;
}

/**
 * The files with a worker each first, then each sharing project's files
 * together. Vitest hands a worker on only when the NEXT file in the queue is
 * from the same project, so two sharing projects interleaved would start a
 * process per file, as if nothing were shared. The short shared files also
 * come last, so a shard ends on work that packs well.
 */
export function inWorkerOrder<T>(
  files: readonly T[],
  project: (file: T) => string,
  orderAlone: (group: readonly T[]) => T[],
  orderSharing: (group: readonly T[]) => T[],
): T[] {
  const alone = files.filter((file) => isAloneProject(project(file)));
  const sharing = files.filter((file) => !isAloneProject(project(file)));
  const projects = [...new Set(sharing.map(project))].sort();
  return [
    ...orderAlone(alone),
    ...projects.flatMap((name) => orderSharing(sharing.filter((file) => project(file) === name))),
  ];
}

export class DurationSequencer extends BaseSequencer {
  private durations: Durations | null = null;

  private weigh(): {
    key: (s: TestSpecification) => string;
    weight: (s: TestSpecification) => number;
  } {
    this.durations ??= loadDurations(process.env.CW_COLLAB_CORE_DEFAULT === 'on');
    const durations = this.durations;
    const root = this.ctx.config.root;
    const key = (s: TestSpecification) => specKey(s.project.name, root, s.moduleId);
    const weight = (s: TestSpecification) =>
      weightOf(durations, key(s), callsBrowserGate(s.moduleId), isAloneProject(s.project.name));
    return { key, weight };
  }

  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const shard = this.ctx.config.shard;
    if (!shard) return files;
    const kind = kindFromEnv(process.env.CW_VITEST_KIND);
    const root = this.ctx.config.root;
    const mine =
      kind === null
        ? files
        : files.filter(
            (s) => kindOf(relPath(root, s.moduleId), callsBrowserGate(s.moduleId)) === kind,
          );
    const { key, weight } = this.weigh();
    return balancedShard(mine, key, weight, shard.index, shard.count);
  }

  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { key, weight } = this.weigh();
    const longest = (group: readonly TestSpecification[]) => longestFirst(group, key, weight);
    // CI draws a new order each run, so a file that leans on what ran before
    // it is found there. Elsewhere the order is the same every time, unless a
    // seed asks for one that CI drew.
    const seed = this.ctx.config.sequence.seed ?? (process.env.CI ? Date.now() : undefined);
    if (seed === undefined) return inWorkerOrder(files, (s) => s.project.name, longest, longest);
    console.log(
      `Shared-worker files run in a random order; the same command with --sequence.seed=${seed} repeats it.`,
    );
    return inWorkerOrder(
      files,
      (s) => s.project.name,
      longest,
      (group) => shuffledAfterLong(group, key, weight, seed),
    );
  }
}
