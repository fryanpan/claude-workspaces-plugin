/**
 * The server suite on the collab core: `bun run test:server --core`.
 *
 * It sets `CW_COLLAB_CORE_DEFAULT=on` for the test processes, so every test
 * board syncs through the core whatever the caller's environment says.
 * ci.yml's `server-core` job runs it, and its `server` job runs the same
 * files with the variable `off`, on the old path, until that path is
 * removed. `collab-core-mode.test.ts` runs in both and fails if either job's
 * servers took the other path. A test that needs one path, or a board on
 * each, says so in its server options and runs in both.
 *
 * Core mode leaves out only the files that cannot reach `createServer`
 * (`boardlessFiles`). The variable is read there and nowhere else, so for
 * them this run would be the `server` run a second time.
 */
import { type ModuleGraph, codeText } from './module-graph.ts';
import { startsProgram, tierOf } from './test-tiers.ts';

export const CORE_MODE_ENV = { CW_COLLAB_CORE_DEFAULT: 'on' } as const;

/** The one module that reads `CW_COLLAB_CORE_DEFAULT`, inside `createServer`. */
export const CREATE_SERVER = 'packages/server/src/server.ts';

/**
 * Whether the switch can act through `path`: it reads the variable, or it
 * starts a program and names a server's entry point. The second is for code
 * outside `test/`, which `tierOf` does not look into.
 */
function usesSwitch(graph: ModuleGraph, path: string): boolean {
  if (!/\.[cm]?[jt]sx?$/.test(path)) return false;
  const code = codeText(graph.tree.read(path));
  return (
    /process\.env\.CW_COLLAB_CORE/.test(code) ||
    (startsProgram(code) && /\bbin\.ts['"`]/.test(code))
  );
}

/**
 * The files the switch cannot touch: no module they load, at any depth, loads
 * `server.ts` or uses the switch some other way; they and their helpers start
 * no program, which could be a server; and they never name the variable. The
 * ordinary run checks the claim: a file on this list that starts a server
 * there fails it (`CW_TEST_NO_BOARD`, unit.preload.ts).
 */
export function boardlessFiles(graph: ModuleGraph, files: readonly string[]): string[] {
  const loaded = new Set<string>();
  for (const f of files) {
    for (const m of graph.closure(f, (p) => !loaded.has(p))) loaded.add(m);
  }
  const switches = [...loaded].filter((m) => usesSwitch(graph, m));
  const reach = graph.dependents([CREATE_SERVER, ...switches], files);
  return files.filter((f) => {
    if (reach.has(f)) return false;
    const { reason } = tierOf(graph, f);
    if (reason === 'program' || reason === 'browser') return false;
    return !graph.tree.read(f).includes('CW_COLLAB_CORE');
  });
}

/** The files core mode runs: `files` without `boardless`. */
export function coreModeFiles(files: readonly string[], boardless: readonly string[]): string[] {
  const out = new Set(boardless);
  return files.filter((f) => !out.has(f));
}
