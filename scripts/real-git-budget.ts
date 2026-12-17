/**
 * The per-case budget for a test under scripts/ that runs real git.
 *
 * Every git call is a process spawn. On this Mac one costs ~20ms, and a case
 * that builds a repo takes 50-150ms. On a loaded CI shard the same spawns ran
 * about six times slower, and the first real-git case in a file, which runs
 * while the shard's other workers are still importing, took 5.4s (run
 * 48190886716, architecture-freshness) against vitest's 5s default. A wait
 * on the scheduler is not a failure of the code under test, so these cases
 * carry their own number, as browser launches do (testing-standards.md, 5).
 */
export const REAL_GIT_TIMEOUT_MS = 30_000;

/** The same budget as a describe block's options: `describe(name, REAL_GIT, fn)`. */
export const REAL_GIT = { timeout: REAL_GIT_TIMEOUT_MS };
