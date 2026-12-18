/**
 * Core mode for the server suite: `bun run test:server --core` runs every
 * test with every test board on the collab core (M8 cutover trial).
 *
 * It sets `CW_COLLAB_CORE_DEFAULT=on` for the test processes, which starts
 * every board and the server-wide setting on (`collab-core-switch.ts`), so a
 * test that never names the core still syncs through it. No test changes.
 * ci.yml's `server-core` job runs it; `collab-core-mode.test.ts` is the
 * control that fails if the variable stopped reaching the test servers.
 *
 * Three files are left out, each for the same kind of reason: they test the
 * SWITCH, so each starts from a board on the current code or from the
 * default being off, which core mode by definition removes. They still run,
 * unchanged, in the ordinary `server` job. A file belongs here only for that
 * reason; a test that fails in core mode for any other reason is a core bug
 * to fix, not a row to add. A switch test that can say so itself passes
 * `collabCoreDefault: false` instead and stays in the run
 * (`collab-core-strip-signal.test.ts`, `owner-proof-widenings.test.ts`).
 *
 * The other files left out are COMPUTED (`boardlessFiles`): the ones that
 * cannot reach `createServer`. The variable is read there and nowhere else,
 * so for them this run would be the ordinary run a second time.
 */
import { type ModuleGraph, codeText } from './module-graph.ts';
import { startsProgram, tierOf } from './test-tiers.ts';

export const CORE_MODE_ENV = { CW_COLLAB_CORE_DEFAULT: 'on' } as const;

/** File → why core mode cannot run it. */
export const CORE_MODE_SKIPS: Readonly<Record<string, string>> = {
  'packages/server/test/collab-core-board.test.ts':
    'compares the core with the current code on one server: it needs one board on each path',
  'packages/server/test/collab-core-move-board.test.ts':
    'moves a board from the current code onto the core and back: the board has to start off',
  'packages/server/test/collab-core-runtime-route.test.ts':
    'asserts the server-wide setting starts off and that an owner request turns it on',
};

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

/**
 * The files core mode runs: `files` without the switch's own tests and
 * without `boardless`. Throws when a skip names a file the suite no longer
 * has, so that list cannot outlive the tests it excuses.
 */
export function coreModeFiles(
  files: readonly string[],
  allFiles: readonly string[],
  boardless: readonly string[] = [],
): string[] {
  const missing = Object.keys(CORE_MODE_SKIPS).filter((f) => !allFiles.includes(f));
  if (missing.length > 0) {
    throw new Error(
      `CORE_MODE_SKIPS names ${missing.join(', ')}, which the suite no longer has; remove the row`,
    );
  }
  const out = new Set([...Object.keys(CORE_MODE_SKIPS), ...boardless]);
  return files.filter((f) => !out.has(f));
}
