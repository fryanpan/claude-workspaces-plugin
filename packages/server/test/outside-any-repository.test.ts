/**
 * A folder in no repository: the server answers for git without starting it.
 *
 * Most docs a server holds are in no repository, and the suite's are almost
 * all in a temporary folder, so `noRepositoryAbove` decides how many git
 * processes both start. It may say yes only where git itself says "not a git
 * repository", which the first block asks git, shape by shape. The second
 * puts a `git` that leaves a mark first on the PATH, so a read that starts
 * one is caught, with a folder that has a `.git` as the positive control.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { deriveRepo } from '../src/activity.ts';
import { clearRepoKinds, scanFolderPaths, scanFolderPathsAsync } from '../src/fs-scan.ts';
import { diffFiles, resolveCommit, resolveCommitAsync } from '../src/git-diff.ts';
import { hardenedGitArgs, hardenedGitEnv, noRepositoryAbove } from '../src/git-hardening.ts';
import { classifyExternalContent } from '../src/git-provenance.ts';

let dir = '';
const PATH = process.env.PATH;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'outside-repo-')));
  clearRepoKinds();
});
afterEach(() => {
  process.env.PATH = PATH;
  rmSync(dir, { recursive: true, force: true });
});

const folder = (...at: string[]): string => {
  const p = join(dir, ...at);
  mkdirSync(p, { recursive: true });
  return p;
};

function git(cwd: string, ...args: string[]) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', env: hardenedGitEnv() });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')}: ${res.stderr}`);
}

/** What the server's own git says about `path`. */
function gitSaysNoRepository(path: string): boolean {
  const res = spawnSync(
    'git',
    hardenedGitArgs(['-C', path, 'rev-parse', '--is-inside-work-tree']),
    { encoding: 'utf8', env: hardenedGitEnv() },
  );
  return res.status === 128 && /not a git repository/i.test(res.stderr);
}

describe('noRepositoryAbove says no more than git does', () => {
  it('is true in a plain folder and any depth below it, as git is', () => {
    const deep = folder('harborlight', 'notes');
    expect(gitSaysNoRepository(deep)).toBe(true);
    expect(noRepositoryAbove(deep)).toBe(true);
  });

  it('is false everywhere git finds a repository, or anything but a plain folder', () => {
    const repo = folder('riverbend');
    git(repo, 'init', '-q');
    const deep = folder('riverbend', 'docs', 'plans');
    const link = join(dir, 'linked-plans');
    symlinkSync(deep, link);
    const bare = folder('store.git');
    git(bare, 'init', '-q', '--bare');
    const pointer = folder('pointer');
    writeFileSync(join(pointer, '.git'), `gitdir: ${join(dir, 'nowhere')}\n`);
    const file = join(folder('saltmarsh'), 'notes.md');
    writeFileSync(file, '# Saltmarsh\n');

    // Inside a work tree, through a link into one, and inside its `.git`.
    for (const p of [repo, deep, link, join(repo, '.git', 'refs')]) {
      expect(gitSaysNoRepository(p), p).toBe(false);
      expect(noRepositoryAbove(p), p).toBe(false);
    }
    // A bare repository: git refuses it in other words, and the folder scan
    // must not read it whole, so it is left to git.
    expect(gitSaysNoRepository(bare)).toBe(false);
    expect(noRepositoryAbove(join(bare, 'refs'))).toBe(false);
    // Nothing plainly absent, so git is asked: a `.git` naming nothing, a
    // file, and a folder that is not there.
    for (const p of [pointer, file, join(dir, 'gone')]) {
      expect(noRepositoryAbove(p), p).toBe(false);
    }
  });
});

describe('a read outside any repository starts no git', () => {
  /** A `git` first on the PATH that marks each start and fails. */
  function watchedGit(): () => boolean {
    const bin = folder('bin');
    const mark = join(dir, 'git-ran');
    writeFileSync(join(bin, 'git'), `#!/bin/sh\necho ran >> '${mark}'\nexit 1\n`);
    chmodSync(join(bin, 'git'), 0o755);
    process.env.PATH = `${bin}:${PATH}`;
    return () => existsSync(mark);
  }

  const seed = (name: string): string => {
    const root = folder(name);
    writeFileSync(join(root, 'plan.md'), '# Harborlight\n');
    return root;
  };

  it('answers what it answers when git finds none', async () => {
    const root = seed('plain');
    const ran = watchedGit();
    expect(scanFolderPaths(root)).toEqual(['plan.md']);
    expect(await scanFolderPathsAsync(root)).toEqual(['plan.md']);
    expect(resolveCommit(root, 'HEAD')).toBeNull();
    expect(await resolveCommitAsync(root, 'HEAD')).toBeNull();
    expect(classifyExternalContent(join(root, 'plan.md'), '# Harborlight\n')).toEqual({
      source: 'unknown',
    });
    const named = deriveRepo({ sourceUrl: join(root, 'plan.md'), workspaceRoot: root });
    expect(named.owner).toBe(basename(root));
    expect(ran()).toBe(false);
  });

  it('positive control: each of them starts git where there is a repository', async () => {
    const reads: Record<string, (root: string) => unknown> = {
      scan: (root) => scanFolderPaths(root),
      scanAsync: (root) => scanFolderPathsAsync(root).catch(() => {}),
      commit: (root) => resolveCommit(root, 'HEAD'),
      commitAsync: (root) => resolveCommitAsync(root, 'HEAD'),
      provenance: (root) => classifyExternalContent(join(root, 'plan.md'), '# Harborlight\n'),
      repoName: (root) => deriveRepo({ sourceUrl: join(root, 'plan.md') }),
    };
    for (const [name, read] of Object.entries(reads)) {
      const root = seed(name);
      mkdirSync(join(root, '.git'));
      const ran = watchedGit();
      await read(root);
      expect(ran(), name).toBe(true);
      rmSync(join(dir, 'git-ran'));
    }
  });

  it('leaves a diff to git, whose words there reach the caller', () => {
    const root = seed('diffed');
    const ran = watchedGit();
    expect(diffFiles(root, 'HEAD', null).ok).toBe(false);
    expect(ran()).toBe(true);
  });
});

describe('the repository an activity event names', () => {
  it('is the origin remote, read by git from a folder below the top', () => {
    const repo = folder('checkout');
    git(repo, 'init', '-q');
    git(repo, 'remote', 'add', 'origin', 'https://example.invalid/harborlight/ferry.git');
    const file = join(folder('checkout', 'docs'), 'plan.md');
    writeFileSync(file, '# Plan\n');
    expect(deriveRepo({ sourceUrl: file })).toEqual({ owner: 'harborlight', name: 'ferry' });
  });

  it('is the top folder and its parent where there is no remote', () => {
    const repo = folder('riverbend', 'survey');
    git(repo, 'init', '-q');
    const file = join(repo, 'plan.md');
    writeFileSync(file, '# Plan\n');
    expect(dirname(repo)).toBe(join(dir, 'riverbend'));
    expect(deriveRepo({ sourceUrl: file })).toEqual({ owner: 'riverbend', name: 'survey' });
  });
});
