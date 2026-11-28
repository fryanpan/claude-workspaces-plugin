/**
 * `gitTracking` in a walled lead's repository. Git is barred there for the
 * server's own git, so the answer used to be `unknown` and the Library never
 * listed a file an agent wrote and then bound as created. The read now runs
 * through the sandboxed git (`git-contained.ts`), which may run `ls-files`.
 *
 * The control arm is the same repository with no root registered, where the
 * plain hardened git answers. macOS only, under the real `sandbox-exec`.
 * Fixtures synthetic, temp dirs only.
 */
import { afterAll, afterEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardSocketRoots, boardSocketRootsPath } from '../src/board-socket-roots.ts';
import {
  setContainedGitBinaryForTest,
  setContainedGitLayersForTest,
} from '../src/git-contained.ts';
import { gitBarred } from '../src/git-hardening.ts';
import { gitTracking } from '../src/git-provenance.ts';
import { boundFiles } from '../src/slow-fs.ts';

const DARWIN = process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec');
const top = realpathSync(mkdtempSync(join(tmpdir(), 'git-tracking-lead-')));
const roots = new BoardSocketRoots(boardSocketRootsPath(join(top, 'data')), undefined, undefined, {
  home: join(top, 'home'),
  uid: 4242,
  realpath: (p) => realpathSync.native(p),
});
const remove = boundFiles.guards.add(roots);
afterEach(() => {
  setContainedGitBinaryForTest(null);
  setContainedGitLayersForTest(null);
});
afterAll(() => {
  remove();
  rmSync(top, { recursive: true, force: true });
});

const git = (repo: string, ...args: string[]) =>
  execFileSync('git', ['-C', repo, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Alice',
      GIT_AUTHOR_EMAIL: 'alice@example.invalid',
      GIT_COMMITTER_NAME: 'Alice',
      GIT_COMMITTER_EMAIL: 'alice@example.invalid',
    },
  });

let n = 0;
/** A committed repository; registered as a lead's root when `walled`. */
function repo(walled: boolean): string {
  n += 1;
  const root = join(top, `harborlight-${n}`);
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'docs', 'handbook.md'), '# Handbook\n');
  git(root, 'init', '-q');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'base');
  if (walled) expect(roots.set(`w-${n}`, [root]).ok).toBe(true);
  return root;
}

describe.skipIf(!DARWIN)("gitTracking in a walled lead's repository", () => {
  it('control: the same repository with no root answers through plain git', async () => {
    const root = repo(false);
    writeFileSync(join(root, 'docs', 'quay-plan.md'), '# Quay plan\n');
    expect(gitBarred(root)).toBe(false);
    expect(await gitTracking(join(root, 'docs', 'quay-plan.md'))).toBe('untracked');
  });

  it("reads a file an agent just wrote in a lead's tree as untracked", async () => {
    const root = repo(true);
    writeFileSync(join(root, 'docs', 'quay-plan.md'), '# Quay plan\n');
    // The premise: the server's own git may not run here.
    expect(gitBarred(root)).toBe(true);
    expect(await gitTracking(join(root, 'docs', 'quay-plan.md'))).toBe('untracked');
  });

  it("reads a committed file in a lead's tree as tracked", async () => {
    const root = repo(true);
    expect(await gitTracking(join(root, 'docs', 'handbook.md'))).toBe('tracked');
  });

  it('reads a name with pathspec characters as that one file', async () => {
    const root = repo(true);
    writeFileSync(join(root, 'docs', 'a?.md'), 'x\n');
    git(root, 'add', 'docs/a?.md');
    git(root, 'commit', '-q', '-m', 'glob');
    writeFileSync(join(root, 'docs', 'ab.md'), 'y\n');
    expect(await gitTracking(join(root, 'docs', 'ab.md'))).toBe('untracked');
  });

  it("answers unknown at the caller's deadline when the contained git is slow", async () => {
    const root = repo(true);
    writeFileSync(join(root, 'docs', 'quay-plan.md'), '# Quay plan\n');
    // A stand-in git that answers nothing, successfully, two seconds late:
    // without the deadline that reads as untracked. No sandbox, so the
    // profile does not refuse the shell it needs.
    const slow = join(top, 'bin', 'git');
    mkdirSync(join(top, 'bin'), { recursive: true });
    writeFileSync(slow, '#!/bin/sh\nsleep 2\n');
    chmodSync(slow, 0o755);
    setContainedGitBinaryForTest(slow);
    setContainedGitLayersForTest({ sandbox: false, settings: true });
    expect(await gitTracking(join(root, 'docs', 'quay-plan.md'), 100)).toBe('unknown');
  });
});
