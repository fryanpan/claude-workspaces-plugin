/**
 * Core mode's file list (`server-core-mode.ts`): it leaves out exactly the
 * switch's own tests, every one of which still exists, and nothing else.
 */
import { describe, expect, it } from 'vitest';
import { diskTree, memoryTree, moduleGraph } from './module-graph.ts';
import {
  CORE_MODE_ENV,
  CORE_MODE_SKIPS,
  boardlessFiles,
  coreModeFiles,
} from './server-core-mode.ts';
import { REPO_ROOT, SUITE_DIR, discover } from './test-server.ts';

describe('coreModeFiles', () => {
  it('leaves out the skipped files and keeps every other one, against the real suite', () => {
    const all = discover(REPO_ROOT, SUITE_DIR);
    const kept = coreModeFiles(all, all);
    const skipped = Object.keys(CORE_MODE_SKIPS);
    expect(kept.length).toBe(all.length - skipped.length);
    for (const f of skipped) expect(kept).not.toContain(f);
    // The control that runs in core mode is not one of them.
    expect(kept).toContain('packages/server/test/collab-core-mode.test.ts');
  });

  it('refuses a skip naming a file the suite no longer has', () => {
    const all = ['packages/server/test/harborlight.test.ts'];
    expect(() => coreModeFiles(all, all)).toThrow(/no longer has/);
  });

  it('turns the default on for the test processes', () => {
    expect(CORE_MODE_ENV.CW_COLLAB_CORE_DEFAULT).toBe('on');
  });
});

describe('boardlessFiles', () => {
  const T = 'packages/server/test';
  const tree = memoryTree({
    'packages/server/src/server.ts': "import './words.ts';\nexport function createServer() {}\n",
    'packages/server/src/words.ts': 'export const words = 1;\n',
    [`${T}/boot.ts`]: "import { createServer } from '../src/server.ts';\ncreateServer();\n",
    [`${T}/direct.test.ts`]: "import { createServer } from '../src/server.ts';\n",
    [`${T}/by-helper.test.ts`]: "import './boot.ts';\n",
    [`${T}/dynamic.test.ts`]: "const m = await import('../src/server.ts');\n",
    [`${T}/starts-one.test.ts`]: "Bun.spawn(['bun', bin]);\n",
    [`${T}/reads-switch.test.ts`]: 'process.env.CW_COLLAB_CORE_DEFAULT;\n',
    'packages/server/src/room.ts': 'export const on = process.env.CW_COLLAB_CORE_DEFAULT;\n',
    'infra/boot.ts': "Bun.spawn(['bun', join(repo, 'packages/server/src/bin.ts')]);\n",
    'infra/list.ts': "Bun.spawn(['git', 'status']);\n",
    [`${T}/second-reader.test.ts`]: "import { on } from '../src/room.ts';\n",
    [`${T}/boots-elsewhere.test.ts`]: "import '../../../infra/boot.ts';\n",
    [`${T}/git-elsewhere.test.ts`]: "import '../../../infra/list.ts';\n",
    [`${T}/words.test.ts`]: "import { words } from '../src/words.ts';\n",
    [`${T}/types.test.ts`]: "import type { ServerHandle } from '../src/server.ts';\n",
  });
  const tests = [
    'direct',
    'by-helper',
    'dynamic',
    'starts-one',
    'reads-switch',
    'second-reader',
    'boots-elsewhere',
    'git-elsewhere',
    'words',
    'types',
  ];

  it('names only the files with no way to a server', () => {
    const files = tests.map((t) => `${T}/${t}.test.ts`);
    expect(boardlessFiles(moduleGraph(tree), files)).toEqual([
      `${T}/git-elsewhere.test.ts`,
      `${T}/words.test.ts`,
      `${T}/types.test.ts`,
    ]);
  });

  it('leaves them out of core mode, and only them, against the real suite', () => {
    const all = discover(REPO_ROOT, SUITE_DIR);
    const boardless = boardlessFiles(moduleGraph(diskTree(REPO_ROOT)), all);
    // Both halves are a real share of the suite; a broken graph makes one empty.
    expect(boardless.length).toBeGreaterThan(300);
    const kept = coreModeFiles(all, all, boardless);
    expect(kept.length).toBeGreaterThan(300);
    expect(kept.length + boardless.length + Object.keys(CORE_MODE_SKIPS).length).toBe(all.length);
    expect(kept).toContain('packages/server/test/collab-core-mode.test.ts');
  });
});
