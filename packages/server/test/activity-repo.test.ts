/** Which repository an activity row names for a file, and that git is not
 *  asked for the top folder when the files on disk already say it. */
import { afterAll, beforeEach, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deriveRepo } from '../src/activity.ts';
import { hardenedGitEnv } from '../src/git-hardening.ts';
import { type WaitLabel, syncWaits } from '../src/sync-waits.ts';

const made: string[] = [];
let top = '';
let repo = '';

function git(cwd: string, ...args: string[]): void {
  const id = ['-c', 'user.name=Alice', '-c', 'user.email=alice@example.com'];
  const res = spawnSync('git', [...id, ...args], { cwd, env: hardenedGitEnv(), encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')}: ${res.stderr}`);
}

/** The repo named for a file in `dir`, and the git calls made to find it. */
function repoOfFileIn(dir: string) {
  syncWaits.drain();
  const named = deriveRepo({ sourceUrl: join(dir, 'notes.md') });
  const calls = syncWaits
    .drain()
    .map((w) => w.label)
    .filter((label) => label.endsWith('(activity)'))
    .sort();
  return { named, calls };
}

const REMOTE_ONLY: WaitLabel[] = ['git remote (activity)'];
const ASKED_GIT: WaitLabel[] = ['git remote (activity)', 'git rev-parse (activity)'];

// A folder per case: `deriveRepo` remembers each folder's answer.
beforeEach(() => {
  top = join(realpathSync(mkdtempSync(join(tmpdir(), 'cw-activity-repo-'))), 'Harborlight');
  made.push(top);
  repo = join(top, 'Riverbend');
  mkdirSync(join(repo, 'docs'), { recursive: true });
  git(repo, 'init', '-q');
});
afterAll(() => {
  for (const dir of made) rmSync(join(dir, '..'), { recursive: true, force: true });
});

test('a repository with an origin is named by it, from any folder inside', () => {
  git(repo, 'remote', 'add', 'origin', 'git@github.com:alice/Saltmarsh.git');
  const named = { owner: 'alice', name: 'Saltmarsh' };
  expect(repoOfFileIn(join(repo, 'docs'))).toEqual({ named, calls: REMOTE_ONLY });
});

test('a repository with no remote is named by its folder', () => {
  const named = { owner: 'Harborlight', name: 'Riverbend' };
  expect(repoOfFileIn(join(repo, 'docs'))).toEqual({ named, calls: REMOTE_ONLY });
});

test('a linked worktree with no remote is named by its own folder', () => {
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'start');
  git(repo, 'worktree', 'add', '-q', join(top, 'Saltmarsh'));
  const named = { owner: 'Harborlight', name: 'Saltmarsh' };
  expect(repoOfFileIn(join(top, 'Saltmarsh'))).toEqual({ named, calls: REMOTE_ONLY });
});

test('a folder reached through a link is named by the repository it is in', () => {
  symlinkSync(join(repo, 'docs'), join(top, 'linked'));
  const named = { owner: 'Harborlight', name: 'Riverbend' };
  expect(repoOfFileIn(join(top, 'linked'))).toEqual({ named, calls: REMOTE_ONLY });
});

test('a work tree the config moves is asked of git', () => {
  mkdirSync(join(top, 'Saltmarsh'));
  git(repo, 'config', 'core.worktree', join(top, 'Saltmarsh'));
  const named = { owner: 'Harborlight', name: 'Saltmarsh' };
  expect(repoOfFileIn(repo)).toEqual({ named, calls: ASKED_GIT });
});

test('a .git git does not accept is passed over for the repository around it', () => {
  const inner = join(repo, 'docs', '.git');
  mkdirSync(join(inner, 'objects'), { recursive: true });
  writeFileSync(join(inner, 'HEAD'), 'ref: refs/heads/main\n');
  const named = { owner: 'Harborlight', name: 'Riverbend' };
  expect(repoOfFileIn(join(repo, 'docs'))).toEqual({ named, calls: ASKED_GIT });
});

// What `deriveRepo` answers where git names no work tree.
const NONE = deriveRepo({});

test('a bare repository, a broken .git and the inside of .git name no repository', () => {
  git(top, 'init', '-q', '--bare', 'bare.git');
  expect(repoOfFileIn(join(top, 'bare.git')).named).toEqual(NONE);
  expect(repoOfFileIn(join(repo, '.git', 'refs')).named).toEqual(NONE);
  mkdirSync(join(top, 'broken'));
  writeFileSync(join(top, 'broken', '.git'), 'not a pointer\n');
  expect(repoOfFileIn(join(top, 'broken')).named).toEqual(NONE);
  git(repo, 'config', 'core.bare', 'yes');
  expect(repoOfFileIn(repo).named).toEqual(NONE);
});
