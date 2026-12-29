/**
 * The graph is asked "can this test reach that module?", and a missed edge is
 * the answer that does harm: a test is skipped that should have run. So most
 * cases here are an edge in a shape that is easy to miss.
 */
import { describe, expect, it } from 'vitest';

import { diskTree, memoryTree, moduleGraph, relativePaths } from './module-graph.ts';
import { REPO_ROOT } from './test-server.ts';

const graphOf = (files: Record<string, string>) => moduleGraph(memoryTree(files));

describe('relativePaths', () => {
  it('finds a path in any quotes, and none inside a longer word', () => {
    const text = `import './a.ts'; import("../b.ts"); \`../../c/d.ts\`; x.../e.ts; https://f.g./h`;
    expect(relativePaths(text)).toEqual(['./a.ts', '../b.ts', '../../c/d.ts']);
  });
});

describe('imports', () => {
  const at = (text: string) =>
    graphOf({ 'p/a.ts': text, 'p/b.ts': '', 'q/c.tsx': '', 'p/dir/index.ts': '' }).imports(
      'p/a.ts',
    );

  it.each([
    ['a static import', "import { b } from './b.ts';", 'p/b.ts'],
    ['one over several lines', "import {\n  b,\n} from './b.ts';", 'p/b.ts'],
    ['a re-export', "export * from './b.ts';", 'p/b.ts'],
    ['a side effect', "import './b.ts';", 'p/b.ts'],
    ['a dynamic import', "await import('./b.ts');", 'p/b.ts'],
    ['a script path given to a program', "spawn('bun', [new URL('./b.ts', here)]);", 'p/b.ts'],
    ['a .js name for a .ts file', "import './b.js';", 'p/b.ts'],
    ['no extension', "import '../q/c';", 'q/c.tsx'],
    ['a directory', "import './dir';", 'p/dir/index.ts'],
    ['one inline type beside a value', "import { type T, b } from './b.ts';", 'p/b.ts'],
  ])('sees %s', (_name, text, to) => {
    expect(at(text)).toEqual([to]);
  });

  it('leaves out a type-only import, which bun erases', () => {
    expect(at("import type {\n  B,\n} from './b.ts';\nimport '../q/c.tsx';")).toEqual(['q/c.tsx']);
  });

  it('follows a workspace package through its exports', () => {
    const g = graphOf({
      'packages/core/package.json':
        '{"main":"src/index.ts","exports":{"./env-names":"./src/env-names.ts"}}',
      'packages/core/src/index.ts': '',
      'packages/core/src/env-names.ts': '',
      'a.ts':
        "import '@claude-workspaces/core';\nimport '@claude-workspaces/core/env-names';\nimport '@claude-workspaces/nothing';",
    });
    expect(g.imports('a.ts')).toEqual([
      'packages/core/src/index.ts',
      'packages/core/src/env-names.ts',
    ]);
  });
});

describe('closure and dependents', () => {
  const g = graphOf({
    'one.ts': "import './two.ts';",
    'two.ts': "import './three.ts';\nimport './one.ts';",
    'three.ts': '',
    'alone.ts': '',
  });

  it('walks to any depth, and ends on a cycle', () => {
    expect([...g.closure('one.ts')].sort()).toEqual(['one.ts', 'three.ts', 'two.ts']);
  });

  it('stops where it is told to', () => {
    expect([...g.closure('one.ts', (p) => p !== 'two.ts')]).toEqual(['one.ts']);
  });

  it('answers the same question from the other end', () => {
    const roots = ['one.ts', 'alone.ts'];
    expect([...g.dependents(['three.ts'], roots)].sort()).toEqual(['one.ts', 'three.ts', 'two.ts']);
    expect([...g.dependents(['alone.ts'], roots)]).toEqual(['alone.ts']);
  });
});

describe('on the real tree', () => {
  it('finds core from a server test through server.ts', () => {
    const g = moduleGraph(diskTree(REPO_ROOT));
    const seen = g.closure('packages/server/test/collab-core-board.test.ts');
    expect(seen).toContain('packages/server/src/server.ts');
    expect(seen).toContain('packages/core/src/index.ts');
  });
});
