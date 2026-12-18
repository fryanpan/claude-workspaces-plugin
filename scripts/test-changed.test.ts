/**
 * `--changed`: the danger is a test left out that the diff breaks, so each
 * case is a way a test can depend on a file, and the last ones are the ways
 * the answer has to give up and say "everything".
 */
import { describe, expect, it } from 'vitest';
import { memoryTree, moduleGraph } from './module-graph.ts';
import { affectedTests } from './test-changed.ts';

const T = 'packages/server/test';
const S = 'packages/server/src';

const graph = moduleGraph(
  memoryTree({
    [`${S}/words.ts`]: 'export const words = 1;\n',
    [`${S}/page.ts`]: "export const css = join(client, 'board.css');\n",
    [`${S}/index.ts`]: '',
    'packages/core/src/index.ts': '',
    [`${T}/suite.preload.ts`]: "import './timing.ts';\n",
    [`${T}/timing.ts`]: '',
    [`${T}/helper.ts`]: "import { words } from '../src/words.ts';\n",
    [`${T}/words.test.ts`]: "import './helper.ts';\n",
    [`${T}/page.test.ts`]: "import { css } from '../src/page.ts';\n",
    [`${T}/index.test.ts`]: "import '../src/index.ts';\n",
    [`${T}/walker.test.ts`]:
      'for (const f of readdirSync(join(import.meta.dir, "../src"))) check(f);\n',
  }),
);
const tests = ['words', 'page', 'index', 'walker'].map((t) => `${T}/${t}.test.ts`);

const affected = (...changed: string[]) => {
  const got = affectedTests(graph, tests, changed);
  return {
    everything: got.everything,
    files: got.files.map((f) => f.slice(T.length + 1).replace('.test.ts', '')),
  };
};

describe('affectedTests', () => {
  it('follows imports through a helper, and adds the test that reads the repository', () => {
    expect(affected(`${S}/words.ts`)).toEqual({ everything: null, files: ['words', 'walker'] });
  });

  it('takes a changed test itself', () => {
    expect(affected(`${T}/page.test.ts`).files).toEqual(['page', 'walker']);
  });

  it('counts a file opened by its quoted name', () => {
    expect(affected('packages/workspaces-app/src/board.css').files).toEqual(['page', 'walker']);
  });

  it('does not take one index.ts for another', () => {
    expect(affected('packages/core/src/index.ts').files).toEqual(['walker']);
    expect(affected(`${S}/index.ts`).files).toEqual(['index', 'walker']);
  });

  it('still finds who loaded a file the diff deleted', () => {
    const gone = moduleGraph(memoryTree({ [`${T}/a.test.ts`]: "import '../src/gone.ts';\n" }));
    const got = affectedTests(gone, [`${T}/a.test.ts`], [`${S}/gone.ts`]);
    expect(got.files).toEqual([`${T}/a.test.ts`]);
  });

  it('runs nothing for an empty diff', () => {
    expect(affected()).toEqual({ everything: null, files: [] });
  });

  it.each([
    ['a dependency', 'bun.lock'],
    ['a package manifest', 'packages/core/package.json'],
    ['a preload', `${T}/suite.preload.ts`],
    ['what a preload loads', `${T}/timing.ts`],
    ['the runner', 'scripts/test-unit.ts'],
    ['server data nothing names', `${S}/rules.sql`],
  ])('runs everything for %s, and says which file', (_name, path) => {
    const got = affected(path);
    expect(got.files).toHaveLength(tests.length);
    expect(got.everything).toContain(path);
  });
});
