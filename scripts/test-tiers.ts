/**
 * Which test files may run in the fast lane (`scripts/test-unit.ts`).
 *
 * Computed on every run from each test and the helpers it loads: there is no
 * list to edit and no marker to write, so a test that stops starting programs
 * joins the lane by itself.
 *
 * The rule is the cost of a thing, not its name. A real server costs 12ms of
 * CPU to start, seed and stop, and a request over loopback 0.2ms (18 Dec, one
 * process on this Mac), so a test that starts a server or opens a socket is
 * IN. Three things are OUT:
 *
 *   program   the test, or a helper it loads, starts another program. Or a
 *             run saw the server start one on its behalf: no test's text says
 *             that `git` runs three modules down, so `unit-durations.json`
 *             records those (`starts`), written by `--record`.
 *   watcher   it waits on the operating system's file watcher.
 *   browser   it drives Chrome.
 *
 * The text can be wrong, so it is not the last word: the lane runs under
 * `packages/server/test/unit.preload.ts`, where starting a program throws,
 * and the run fails naming the file.
 */
import { type ModuleGraph, codeText } from './module-graph.ts';

export type Reason = 'program' | 'watcher' | 'browser';

export interface Tier {
  lane: boolean;
  /** Why it is out. Absent when it is in. */
  reason?: Reason;
  /** The module that decided it, or the program a run saw start. */
  because?: string;
}

const BROWSER = /\b(?:chromeForSuite|launchChrome|resolveChromeBin)\b/;
const PROGRAM =
  /['"](?:node:)?child_process['"]|\bBun\.(?:spawn|spawnSync|\$)|\{[^}]*(?:\$|\bspawn(?:Sync)?\b)[^}]*\}\s*from\s*['"]bun['"]/;
const WATCHER = /\bfs\.watch\b|\bcreateFolderWatches\b/;

/** Whether this code starts a program itself. */
export const startsProgram = (code: string): boolean => PROGRAM.test(code);

/**
 * The subject under test is not a helper. `server.ts` and
 * `infra/project-machine/machines.ts` can start a dozen programs, and a test
 * that loads one starts none of them by doing so; most hand it a fake. So the
 * walk stays inside `test/` directories. What that hides, the recorded
 * `starts` and the preload catch.
 */
export function isSupport(path: string): boolean {
  return /(?:^|\/)tests?\//.test(path);
}

/** The program-starting modules, remembered: 1,500 tests share 150 helpers. */
const codeCache = new WeakMap<ModuleGraph, Map<string, Reason | null>>();

function reasonIn(graph: ModuleGraph, path: string): Reason | null {
  let cache = codeCache.get(graph);
  if (!cache) {
    cache = new Map();
    codeCache.set(graph, cache);
  }
  const hit = cache.get(path);
  if (hit !== undefined) return hit;
  const code = /\.[cm]?[jt]sx?$/.test(path) ? codeText(graph.tree.read(path)) : '';
  const reason = BROWSER.test(code)
    ? 'browser'
    : startsProgram(code)
      ? 'program'
      : WATCHER.test(code)
        ? 'watcher'
        : null;
  cache.set(path, reason);
  return reason;
}

const RANK: Record<Reason, number> = { browser: 0, program: 1, watcher: 2 };

export function tierOf(
  graph: ModuleGraph,
  file: string,
  starts: Readonly<Record<string, string>> = {},
): Tier {
  let best: { reason: Reason; because: string } | null = null;
  for (const m of graph.closure(file, isSupport)) {
    const reason = reasonIn(graph, m);
    if (reason && (!best || RANK[reason] < RANK[best.reason])) best = { reason, because: m };
  }
  if (best) return { lane: false, ...best };
  const started = starts[file];
  if (started !== undefined) return { lane: false, reason: 'program', because: started };
  return { lane: true };
}

export interface Split {
  lane: string[];
  out: { file: string; reason: Reason; because: string }[];
}

/** Every file of `files`, in exactly one of the two lists. */
export function splitTiers(
  graph: ModuleGraph,
  files: readonly string[],
  starts: Readonly<Record<string, string>> = {},
): Split {
  const split: Split = { lane: [], out: [] };
  for (const file of files) {
    const t = tierOf(graph, file, starts);
    if (t.lane) split.lane.push(file);
    else split.out.push({ file, reason: t.reason ?? 'program', because: t.because ?? '' });
  }
  return split;
}
