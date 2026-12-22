/**
 * The deploy's fetch, against a real local remote with a branch name that the
 * checkout cannot store: it holds a leftover `origin/tmp`, and the remote now
 * has `tmp/harborlight`. Only git is real; install and restart are fakes.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitErrorLine, readDeploySource } from '../src/deploy-source.ts';
import { runDeploy, spawnGit } from '../src/deploy.ts';

let dir: string;
let remote: string;
let author: string;
let checkout: string;

/** Git without the GIT_* variables a hook exports, which name another repo. */
function git(cwd: string, ...args: string[]): string {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')),
  );
  return execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    cwd,
    encoding: 'utf8',
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function pushCommit(branch: string, body: string): string {
  writeFileSync(join(author, 'menu.txt'), body);
  git(author, 'add', '.');
  git(author, 'commit', '-qm', body);
  git(author, 'push', '-q', 'origin', `HEAD:refs/heads/${branch}`);
  return git(author, 'rev-parse', 'HEAD');
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cw-deploy-fetch-'));
  remote = join(dir, 'remote.git');
  author = join(dir, 'author');
  checkout = join(dir, 'checkout');
  git(dir, 'init', '-q', '--bare', '-b', 'main', remote);
  git(dir, 'init', '-q', '-b', 'main', author);
  git(author, 'remote', 'add', 'origin', remote);
  pushCommit('main', 'first');
  git(dir, 'clone', '-q', remote, checkout);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function deploy() {
  let restarts = 0;
  const run = spawnGit(checkout);
  const result = await runDeploy({
    git: run,
    readSource: () => readDeploySource(checkout, run),
    busyDocs: () => [],
    install: () => ({ ok: true }),
    wait: async () => {},
    restart: () => {
      restarts++;
    },
    now: () => 1_700_000_000_000,
  });
  return { result, restarts };
}

function clashingBranch(): void {
  git(checkout, 'update-ref', 'refs/remotes/origin/tmp', 'HEAD');
  git(author, 'push', '-q', 'origin', 'HEAD:refs/heads/tmp/harborlight');
}

describe('the deploy fetch', () => {
  it('deploys main when another branch on the remote cannot be stored', async () => {
    clashingBranch();
    const tip = pushCommit('main', 'second');
    // Control: the clash is real, so a fetch of every branch exits 1 here.
    // Its wording depends on git's version, so only the exit code is read.
    expect(Bun.spawnSync(['git', 'fetch', '--quiet', 'origin'], { cwd: checkout }).exitCode).toBe(
      1,
    );
    git(checkout, 'update-ref', 'refs/remotes/origin/main', 'HEAD');

    const { result, restarts } = await deploy();

    expect(result.message).toContain('1 commit');
    expect(result.status).toBe('deployed');
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(tip);
    expect(restarts).toBe(1);
  });

  it('fetches the branch the checkout follows when that is not main', async () => {
    pushCommit('riverbend/release', 'release one');
    git(checkout, 'fetch', '-q', 'origin');
    git(checkout, 'checkout', '-q', '-b', 'release', '--track', 'origin/riverbend/release');
    const tip = pushCommit('riverbend/release', 'release two');

    const { result } = await deploy();

    expect(result.status).toBe('deployed');
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(tip);
  });

  it("puts git's own error in the message when the fetch fails", async () => {
    const before = git(checkout, 'rev-parse', 'HEAD');
    pushCommit('main', 'second');
    // A lock another git process left behind: origin answers, the store fails.
    writeFileSync(join(checkout, '.git', 'refs', 'remotes', 'origin', 'main.lock'), '');

    const { result, restarts } = await deploy();

    expect(result.status).toBe('error');
    expect(result.message).toContain('git fetch failed');
    expect(result.message).toContain("cannot lock ref 'refs/remotes/origin/main'");
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(before);
    expect(restarts).toBe(0);
  });
});

describe('gitErrorLine', () => {
  it('skips warnings, advice and progress', () => {
    const stderr = [
      '** WARNING: connection is not using a post-quantum key exchange algorithm.',
      "Warning: Permanently added 'git.example' to the list of known hosts.",
      'From git.example:harborlight/menu',
      ' ! [new branch] tmp/a -> origin/tmp/a  (unable to update local ref)',
      'git@git.example: Permission denied (publickey).',
      'fatal: Could not read from remote repository.',
    ].join('\n');
    expect(gitErrorLine(stderr)).toBe('git@git.example: Permission denied (publickey).');
  });

  it('joins a sentence that git breaks before a quoted command', () => {
    const stderr = [
      'error: some local refs could not be updated; try running',
      " 'git remote prune origin' to remove any old, conflicting branches",
    ].join('\n');
    expect(gitErrorLine(stderr)).toBe(
      "error: some local refs could not be updated; try running 'git remote prune origin' to remove any old, conflicting branches",
    );
  });

  it('names a refused host key rather than the banner above it', () => {
    const stderr = [
      '@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@',
      '@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @',
      'Host key for git.example has changed and you have requested strict checking.',
      'Host key verification failed.',
      'fatal: Could not read from remote repository.',
    ].join('\n');
    expect(gitErrorLine(stderr)).toBe('Host key verification failed.');
  });

  it('removes credentials from a URL', () => {
    const clean = "fatal: unable to access 'https://git.example/menu.git': timed out";
    for (const url of [
      'https://alice:not-a-real-one@git.example/menu.git',
      'https://alice:not/a-real-one@git.example/menu.git',
      'https://git.example/menu.git?key=not-a-real-one',
    ]) {
      expect(gitErrorLine(`fatal: unable to access '${url}': timed out`)).toBe(clean);
    }
  });

  it('says so when git printed nothing', () => {
    expect(gitErrorLine('')).toBe('git gave no reason');
  });
});
