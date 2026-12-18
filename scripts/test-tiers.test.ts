/** Which tests may run in the fast lane, and that every test is on one side. */
import { describe, expect, it } from 'vitest';
import { diskTree, memoryTree, moduleGraph } from './module-graph.ts';
import { REPO_ROOT, SUITE_DIR, discover } from './test-server.ts';
import { splitTiers, tierOf } from './test-tiers.ts';

const T = 'packages/server/test';
const FILE = `${T}/harborlight.test.ts`;

const tierFor = (text: string, others: Record<string, string> = {}, starts = {}) =>
  tierOf(moduleGraph(memoryTree({ [FILE]: text, ...others })), FILE, starts);

describe('tierOf', () => {
  it.each([
    ['plain logic', 'expect(1).toBe(1);'],
    ['a real server', "import { createServer } from '../src/server.ts';\ncreateServer({});"],
    ['a WebSocket', 'new WebSocket(`ws://127.0.0.1:${port}/`);'],
    ['a listener', 'Bun.serve({ port: 0, fetch });'],
    ['a sleep from bun', "import { sleep } from 'bun';"],
    ['a child process type', "import type { ChildProcess } from 'node:child_process';"],
    ['a comment about Bun.spawn', '// Bun.spawn is what prod calls here\nexpect(1).toBe(1);'],
  ])('keeps %s in', (_name, text) => {
    expect(tierFor(text)).toEqual({ lane: true });
  });

  it.each([
    ['node:child_process', "import { spawnSync } from 'node:child_process';", 'program'],
    ['Bun.spawn', "Bun.spawn(['git']);", 'program'],
    ['Bun.$', 'await Bun.$`git status`;', 'program'],
    ['the shell imported by name', "import { $ } from 'bun';", 'program'],
    ['spawn imported by name', "import {\n  sleep,\n  spawn,\n} from 'bun';", 'program'],
    ['the folder watcher', "import { createFolderWatches } from '../src/w.ts';", 'watcher'],
    ['Chrome', "import { launchChrome } from '../../../scripts/chrome.ts';", 'browser'],
  ])('puts %s out', (_name, text, reason) => {
    expect(tierFor(text)).toEqual({ lane: false, reason, because: FILE });
  });

  it('puts a test out for what a helper of a helper does, and names that helper', () => {
    const tier = tierFor("import './a.ts';", {
      [`${T}/a.ts`]: "import './git-repo.ts';",
      [`${T}/git-repo.ts`]: "import { execFileSync } from 'node:child_process';",
    });
    expect(tier).toEqual({ lane: false, reason: 'program', because: `${T}/git-repo.ts` });
  });

  it('keeps a test in when only the code under test could start a program', () => {
    const src = { 'packages/server/src/deploy.ts': "Bun.spawnSync(['git', 'pull']);" };
    expect(tierFor("import { plan } from '../src/deploy.ts';", src)).toEqual({ lane: true });
  });

  it('puts it out once a run has seen that code start one', () => {
    const tier = tierFor("import '../src/deploy.ts';", {}, { [FILE]: 'git' });
    expect(tier).toEqual({ lane: false, reason: 'program', because: 'git' });
  });
});

describe('splitTiers', () => {
  it('puts every file of the real suite on exactly one side', () => {
    const files = discover(REPO_ROOT, SUITE_DIR);
    const { lane, out } = splitTiers(moduleGraph(diskTree(REPO_ROOT)), files);
    expect([...lane, ...out.map((o) => o.file)].sort()).toEqual([...files].sort());
    // A broken rule sends everything to one side.
    expect(lane.length).toBeGreaterThan(500);
    expect(out.length).toBeGreaterThan(50);
  });
});
