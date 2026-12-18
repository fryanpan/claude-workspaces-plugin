/**
 * Which of a set of tests a diff can affect: `scripts/test-unit.ts --changed`.
 *
 * A test is affected when it can load a changed module. The module graph
 * answers that for imports, and it cannot see a file opened by name at run
 * time, so two more rules widen the answer:
 *
 *   - a module that spells a changed file's name in quotes counts as loading
 *     it (`join(dir, 'board.css')`);
 *   - a test that finds its way to the repository from its own location and
 *     reads files there runs on every diff, because the names it reads may be
 *     built or listed rather than written.
 *
 * And where neither rule can be trusted the answer is "everything", with the
 * reason, for the caller to print. CI runs every file whatever this says.
 *
 * A changed client module that no server module imports or names affects no
 * test here: the only way from one to a server test is a client build, a
 * build is another program, and a test that starts one is not in the lane.
 */
import { basename } from 'node:path/posix';
import { type ModuleGraph, codeText, resolveModule } from './module-graph.ts';
import { isSupport } from './test-tiers.ts';

export interface Affected {
  /** The tests to run, in the order given. */
  files: string[];
  /** Why that is all of them, when the diff could not be followed. */
  everything: string | null;
  /** How many run on every diff because they read repository files. */
  readers: number;
}

/** A change to one of these can change any test, through no import at all. */
const GLOBAL = [
  /^(?:package\.json|bun\.lock|bunfig\.toml|tsconfig[\w.]*\.json)$/,
  /^packages\/[^/]+\/(?:package\.json|bunfig\.toml|tsconfig\.json|test\/bunfig\.toml)$/,
  /^patches\//,
  /^scripts\/(?:test-unit|test-tiers|test-changed|module-graph)\.ts$/,
];

/** Loaded by `bun test` before every file, so every test depends on them. */
export const PRELOADS = [
  'packages/server/test/suite.preload.ts',
  'packages/server/test/unit.preload.ts',
];

const FINDS_REPO = /import\.meta\.(?:dir|dirname|url|path)\b|process\.cwd\(\)|\b__dirname\b/;
const READS =
  /\breadFile|\bBun\.file\(|\breaddir|\bGlob\(|\bcreateReadStream\(|\bcopyFile|\bcpSync\(/;

/** Whether `file`, or a helper it loads, reads files it finds by location. */
export function readsRepository(graph: ModuleGraph, file: string): boolean {
  for (const m of graph.closure(file, isSupport)) {
    if (!/\.[cm]?[jt]sx?$/.test(m)) continue;
    const code = codeText(graph.tree.read(m));
    if (FINDS_REPO.test(code) && READS.test(code)) return true;
  }
  return false;
}

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The modules of `among` that spell one of `paths` by name at the end of a
 * quoted string, by the path they spell. A relative path that resolves to
 * some OTHER file is not a mention: `./index.ts` is everywhere.
 */
export function mentions(
  graph: ModuleGraph,
  paths: readonly string[],
  among: Iterable<string>,
): Map<string, Set<string>> {
  const byName = new Map<string, string[]>();
  for (const p of paths) byName.set(basename(p), [...(byName.get(basename(p)) ?? []), p]);
  const out = new Map<string, Set<string>>(paths.map((p) => [p, new Set<string>()]));
  if (byName.size === 0) return out;
  const names = [...byName.keys()].map(escape).join('|');
  const re = new RegExp(`(?<![\\w.@+-])([\\w./@+-]*/)?(${names})['"\`]`, 'g');
  for (const m of among) {
    const text = graph.tree.read(m);
    if (![...byName.keys()].some((n) => text.includes(n))) continue;
    for (const [, dir = '', name = ''] of codeText(text).matchAll(re)) {
      const from = m.slice(0, m.lastIndexOf('/'));
      const target = /^\.{1,2}\//.test(dir)
        ? resolveModule(graph.tree, new URL(`${dir}${name}`, `file:///${from}/`).pathname.slice(1))
        : null;
      for (const p of byName.get(name) ?? []) {
        if (target === null || target === p) out.get(p)?.add(m);
      }
    }
  }
  return out;
}

export function affectedTests(
  graph: ModuleGraph,
  tests: readonly string[],
  changed: readonly string[],
): Affected {
  const readers = tests.filter((f) => readsRepository(graph, f));
  const all = (why: string): Affected => ({
    files: [...tests],
    everything: why,
    readers: readers.length,
  });

  const preloads = new Set(PRELOADS.flatMap((p) => [...graph.closure(p, isSupport)]));
  for (const p of changed) {
    if (GLOBAL.some((re) => re.test(p)) || preloads.has(p)) return all(`${p} can change any test`);
  }

  const universe = new Set(tests);
  for (const t of tests) {
    for (const m of graph.imports(t)) if (!universe.has(m)) addClosure(graph, m, universe);
  }
  const named = mentions(graph, changed, universe);
  const seeds = new Set<string>();
  for (const p of changed) {
    const by = named.get(p) ?? new Set<string>();
    const isModule = /\.(?:[cm]?[jt]sx?|json|css|md|mdx)$/.test(p);
    if (!universe.has(p) && by.size === 0 && !isModule && /^packages\/(?:server|core)\//.test(p)) {
      return all(`nothing names ${p}, so what reads it is not known`);
    }
    seeds.add(p);
    for (const m of by) seeds.add(m);
  }
  const hit = graph.dependents(seeds, tests);
  const always = new Set(readers);
  return {
    files: tests.filter((f) => hit.has(f) || (changed.length > 0 && always.has(f))),
    everything: null,
    readers: readers.length,
  };
}

/** Adds `path` and all it can load to `into`, skipping what is there. */
function addClosure(graph: ModuleGraph, path: string, into: Set<string>): void {
  into.add(path);
  for (const m of graph.closure(path, (p) => !into.has(p))) into.add(m);
}
