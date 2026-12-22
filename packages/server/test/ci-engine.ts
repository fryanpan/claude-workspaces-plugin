/**
 * Which engine each CI job says its test servers run on.
 *
 * Read from the job's own name (`GITHUB_JOB`), never from
 * `CW_COLLAB_CORE_DEFAULT`: a job that lost that variable would otherwise
 * run the shipped default and still agree with itself. The controls in
 * `collab-core-mode.test.ts` and `board-engine-browser.test.ts` compare this
 * with the engine a server really used.
 */
export type Engine = 'core' | 'old';

const ENGINE_OF_JOB: Readonly<Record<string, Engine>> = {
  client: 'old',
  'client-browser': 'old',
  server: 'old',
  'server-core': 'core',
  'client-browser-core': 'core',
};

/** The engine this run must be on, or null where no listed job runs it.
 *  Throws for a ci.yml job that is not listed, so a renamed job cannot skip
 *  its control; a renamed workflow keeps it. */
export function engineOfJob(env: Record<string, string | undefined>): Engine | null {
  if (!env.GITHUB_JOB) return null;
  const engine = ENGINE_OF_JOB[env.GITHUB_JOB];
  if (!engine && env.GITHUB_WORKFLOW !== 'CI') return null;
  if (!engine) throw new Error(`ci-engine.ts names no engine for the job ${env.GITHUB_JOB}`);
  return engine;
}
