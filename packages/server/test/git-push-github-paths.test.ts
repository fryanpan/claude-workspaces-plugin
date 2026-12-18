/**
 * Which `.github/` paths a push touches (`git-push/github-paths.ts`), over a
 * real repository: what counts, what does not, and commits built to make
 * git list more names than fit in memory.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { MAX_GIT_OUTPUT, ScratchRepo, realGit } from '../src/git-push/git.ts';
import { githubPaths } from '../src/git-push/github-paths.ts';
import { type PushRecord, PushRecords } from '../src/git-push/records.ts';
import { GIT_ENV, PUSH_TEST_TIMEOUT_MS, git } from './git-push-fixture.ts';

setDefaultTimeout(PUSH_TEST_TIMEOUT_MS);

let root: string;
let dir: string;
let repo: ScratchRepo;
/** Upstream's main: it has a workflow already. */
let main: string;

const commit = (files: Record<string, string | null>, message = 'Change') => {
  for (const [path, text] of Object.entries(files)) {
    if (text === null) git(dir, 'rm', '--quiet', path);
    else {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
      git(dir, 'add', path);
    }
  }
  git(dir, 'commit', '--quiet', '-m', message);
  return git(dir, 'rev-parse', 'HEAD');
};
const branch = (name: string, from = main) => git(dir, 'checkout', '--quiet', '-B', name, from);
/** An object git reads from stdin. */
const make = (args: string[], input: string) => {
  const r = spawnSync('git', args, { cwd: dir, env: GIT_ENV, input, encoding: 'utf8' });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout.trim();
};
/** A tree holding 20 to the 9th files, in a few hundred bytes. */
const bomb = () => {
  let tree = make(['mktree'], `100644 blob ${make(['hash-object', '-w', '--stdin'], 'x')}\tf\n`);
  for (let level = 0; level < 9; level++) {
    const rows = Array.from({ length: 20 }, (_, i) => `040000 tree ${tree}\td${i}\n`);
    tree = make(['mktree'], rows.join(''));
  }
  return tree;
};

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'github-paths-'));
  dir = join(root, 'repo');
  mkdirSync(dir);
  git(dir, 'init', '--quiet', '--initial-branch=main');
  main = commit({ 'README.md': 'Tides\n', '.github/workflows/ci.yml': 'on: push\n' }, 'Seed');
  repo = new ScratchRepo(join(dir, '.git'), realGit, join(root, 'auth'));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('githubPaths', () => {
  it('finds nothing in a push that leaves upstream’s own workflows alone', async () => {
    branch('plain');
    const tip = commit({ 'README.md': 'High tides\n' });
    expect(await githubPaths(repo, main, tip, [main], 10)).toEqual([]);
  });

  it('names what was added, changed, deleted, or added and removed again', async () => {
    branch('touched');
    commit({ '.github/workflows/gone.yml': 'on: push\n' });
    commit({ '.github/workflows/gone.yml': null });
    const tip = commit({ '.github/workflows/ci.yml': null, '.GitHub/CODEOWNERS': '* @alice\n' });
    const paths = (await githubPaths(repo, main, tip, [main], 10)) ?? [];
    expect(paths).toContain('.github/workflows/gone.yml');
    expect(paths).toContain('.github/workflows/ci.yml');
    expect(paths.map((p) => p.toLowerCase())).toContain('.github/codeowners');
  });

  it('answers for a commit naming billions of paths, inside .github/ and out', async () => {
    const tree = bomb();
    const keep = git(dir, 'rev-parse', `${main}:.github`);
    const outside = make(['mktree'], `040000 tree ${keep}\t.github\n040000 tree ${tree}\ttides\n`);
    const inside = make(['mktree'], `040000 tree ${tree}\t.github\n`);
    const at = (t: string) => git(dir, 'commit-tree', t, '-p', main, '-m', 'Many');
    expect(await githubPaths(repo, main, at(outside), [main], 10)).toEqual([]);
    const held = (await githubPaths(repo, main, at(inside), [main], 10)) ?? [];
    expect(held.length).toBeGreaterThan(0);
    expect(held.every((p) => p.startsWith('.github/'))).toBe(true);
  });

  it('is null when git cannot read the commits', async () => {
    expect(await githubPaths(repo, main, 'a'.repeat(40), [main], 10)).toBeNull();
  });
});

describe('realGit', () => {
  it('fails a call whose output runs past the cap', async () => {
    const blob = make(['hash-object', '-w', '--stdin'], 'x'.repeat(MAX_GIT_OUTPUT + 1));
    const r = await repo.git(['cat-file', 'blob', blob]);
    expect(r.code).not.toBe(0);
    expect(r.stdout.length).toBeLessThanOrEqual(MAX_GIT_OUTPUT);
  });
});

describe('the push records', () => {
  it('keeps a push that still waits, however many finished after it', () => {
    const at = mkdtempSync(join(root, 'records-'));
    const row = (id: string, n: number, state: PushRecord['state']): PushRecord => ({
      id,
      boardId: 'w-riverbend',
      repo: 'Harborlight/notes',
      branch: 'tide',
      state,
      requestedBy: 'Riverbend Lead',
      at: n,
      updatedAt: n,
    });
    const rows = [
      row('held', 1, 'awaiting-approval'),
      row('approved', 2, 'approved'),
      ...Array.from({ length: 600 }, (_, i) => row(`r${i}`, i + 3, 'refused')),
    ];
    writeFileSync(join(at, 'pushes.json'), JSON.stringify(rows));
    const records = new PushRecords(at);
    records.put(row('last', 1000, 'refused'));
    const kept = new PushRecords(at).all().map((r) => r.id);
    expect(kept).toContain('held');
    expect(kept).toContain('approved');
    expect(kept).toContain('last');
    expect(kept).not.toContain('r0');
    expect(kept).toHaveLength(502);
  });
});
