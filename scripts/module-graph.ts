/**
 * Which modules each module of this repository can load, read from their text.
 *
 * `scripts/test-tiers.ts` (which test may join the fast lane),
 * `scripts/test-unit.ts --changed` (which tests a diff can affect) and
 * `scripts/server-core-mode.ts` (which tests can reach `createServer`) all ask
 * this one question, and all three are wrong in the dangerous direction when
 * an edge is MISSED. So an edge is any relative path in the text that names a
 * module, wherever it stands: an import, a dynamic import, `new URL('./x.ts',
 * …)`, a script path handed to a child process. An edge too many runs a test
 * that did not need to run. `import type` is the one thing left out, because
 * bun erases it.
 *
 * Text, not a parser: 3,000 files are read for one answer, and the vitest
 * suite that tests this runs on node, which has no `Bun.Transpiler`.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path/posix';

/** Where module text comes from. Tests hand in a `Map`; the scripts, a disk. */
export interface SourceTree {
  has(path: string): boolean;
  /** The text of `path`, or '' when it is not there. */
  read(path: string): string;
}

export function memoryTree(files: Record<string, string>): SourceTree {
  return {
    has: (p) => p in files,
    read: (p) => files[p] ?? '',
  };
}

const MODULE = /\.(?:[cm]?[jt]sx?|json|css)$/;

/** The modules on disk under `root`, read once each. */
export function diskTree(root: string): SourceTree {
  const text = new Map<string, string>();
  const known = new Map<string, boolean>();
  return {
    has(p) {
      let hit = known.get(p);
      if (hit === undefined) {
        hit = existsSync(join(root, p));
        known.set(p, hit);
      }
      return hit;
    },
    read(p) {
      let hit = text.get(p);
      if (hit === undefined) {
        try {
          hit = readFileSync(join(root, p), 'utf8');
        } catch {
          hit = '';
        }
        text.set(p, hit);
      }
      return hit;
    },
  };
}

/** `import type … from '…'` and `export type … from '…'`, which bun erases. */
const TYPE_ONLY = /\b(?:import|export)\s+type\s+[^;'"]*?\bfrom\s*['"][^'"]+['"]/g;

/** Text with the erased imports gone. */
export function runtimeText(text: string): string {
  return text.replace(TYPE_ONLY, '');
}

/** Runtime text without whole-line comments: for asking what the CODE does. */
export function codeText(text: string): string {
  return runtimeText(text)
    .split('\n')
    .filter((l) => !/^\s*(?:\/\/|\*|\/\*)/.test(l))
    .join('\n');
}

const PATH_TAIL = /[\w./@+-]+/y;

/**
 * Every `./…` and `../…` in the text, in any quotes or none. Found with
 * `indexOf`, because one regex for the whole shape was half the run.
 */
export function relativePaths(text: string): string[] {
  const out: string[] = [];
  for (let i = text.indexOf('./'); i !== -1; i = text.indexOf('./', i)) {
    const start = text[i - 1] === '.' ? i - 1 : i;
    i += 2;
    if (/[\w.]/.test(text[start - 1] ?? '')) continue;
    PATH_TAIL.lastIndex = i;
    const tail = PATH_TAIL.exec(text);
    if (!tail) continue;
    i = PATH_TAIL.lastIndex;
    out.push(text.slice(start, i));
  }
  return out;
}

const WORKSPACE = /@claude-workspaces\/([\w-]+)((?:\/[\w.-]+)*)/g;

/** The module a path names, trying what a bundler would try. */
export function resolveModule(tree: SourceTree, base: string): string | null {
  if (MODULE.test(base) && tree.has(base)) return base;
  const stem = base.replace(/\.[cm]?js$/, '');
  for (const p of [`${stem}.ts`, `${stem}.tsx`, `${stem}.mjs`, `${stem}/index.ts`]) {
    if (tree.has(p)) return p;
  }
  return null;
}

type Exports = Record<string, string>;

/** Reads each workspace package's `exports` once. */
function packageResolver(tree: SourceTree): (name: string, sub: string) => string | null {
  const cache = new Map<string, Exports>();
  return (name, sub) => {
    let map = cache.get(name);
    if (!map) {
      map = {};
      try {
        const raw = JSON.parse(tree.read(`packages/${name}/package.json`)) as {
          exports?: Exports;
          main?: string;
        };
        map = { ...(raw.main ? { '.': raw.main } : {}), ...raw.exports };
      } catch {
        // No such package: the specifier names something outside the repo.
      }
      cache.set(name, map);
    }
    const target = map[sub === '' ? '.' : `.${sub}`];
    return target ? normalize(join('packages', name, target)) : null;
  };
}

export interface ModuleGraph {
  tree: SourceTree;
  /** The modules `path` can load directly. */
  imports(path: string): readonly string[];
  /** `path` and everything it can load. `follow` stops the walk at a module. */
  closure(path: string, follow?: (path: string) => boolean): Set<string>;
  /** `seeds`, and every module `roots` can load that can load one of them. */
  dependents(seeds: Iterable<string>, roots: readonly string[]): Set<string>;
}

export function moduleGraph(tree: SourceTree): ModuleGraph {
  const edges = new Map<string, readonly string[]>();
  const inPackage = packageResolver(tree);

  const imports = (path: string): readonly string[] => {
    const hit = edges.get(path);
    if (hit) return hit;
    const out = new Set<string>();
    if (/\.[cm]?[jt]sx?$/.test(path)) {
      const text = runtimeText(tree.read(path));
      for (const spec of relativePaths(text)) {
        const to = resolveModule(tree, normalize(join(dirname(path), spec)));
        if (to && to !== path) out.add(to);
      }
      for (const m of text.matchAll(WORKSPACE)) {
        const to = inPackage(m[1] ?? '', m[2] ?? '');
        if (to && tree.has(to)) out.add(to);
      }
    }
    const list = [...out];
    edges.set(path, list);
    return list;
  };

  const closure = (path: string, follow: (p: string) => boolean = () => true): Set<string> => {
    const seen = new Set([path]);
    const todo = [path];
    for (let p = todo.pop(); p !== undefined; p = todo.pop()) {
      for (const to of imports(p)) {
        if (seen.has(to) || !follow(to)) continue;
        seen.add(to);
        todo.push(to);
      }
    }
    return seen;
  };

  let reverse: { roots: readonly string[]; from: Map<string, string[]> } | null = null;
  const reverseOf = (roots: readonly string[]): Map<string, string[]> => {
    if (reverse?.roots === roots) return reverse.from;
    const from = new Map<string, string[]>();
    const seen = new Set(roots);
    const todo = [...roots];
    for (let p = todo.pop(); p !== undefined; p = todo.pop()) {
      for (const to of imports(p)) {
        const at = from.get(to);
        if (at) at.push(p);
        else from.set(to, [p]);
        if (seen.has(to)) continue;
        seen.add(to);
        todo.push(to);
      }
    }
    reverse = { roots, from };
    return from;
  };

  const dependents = (seeds: Iterable<string>, roots: readonly string[]): Set<string> => {
    const from = reverseOf(roots);
    const seen = new Set(seeds);
    const todo = [...seen];
    for (let p = todo.pop(); p !== undefined; p = todo.pop()) {
      for (const by of from.get(p) ?? []) {
        if (seen.has(by)) continue;
        seen.add(by);
        todo.push(by);
      }
    }
    return seen;
  };

  return { tree, imports, closure, dependents };
}
