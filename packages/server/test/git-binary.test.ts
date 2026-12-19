/** `git-binary.ts`: which git the server starts. No real `xcrun` is run. */
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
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
import { findWithXcrun, isTrustedGit, resolveServerGit, serverGit } from '../src/git-binary.ts';
import { GIT_CANDIDATES } from '../src/git-contained.ts';
import { resolveCommit } from '../src/git-diff.ts';

const top = realpathSync(mkdtempSync(join(tmpdir(), 'cw-git-binary-')));
const bin = join(top, 'Riverbend', 'usr', 'bin');
const realGit = join(bin, 'git');
const ran = join(top, 'ran');

function script(path: string, body: string): string {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

/** A Mac whose `git` is Apple's launcher and whose lookup finds `realGit`. */
const mac = {
  platform: 'darwin',
  onPath: () => '/usr/bin/git',
  find: () => Promise.resolve(realGit),
  trusted: () => true,
};

beforeEach(() => {
  mkdirSync(bin, { recursive: true });
  script(realGit, `touch '${ran}'; exit 1`);
});
// Any platform but macOS puts the answer back to plain `git`.
afterEach(() => resolveServerGit({ platform: 'linux' }));
afterAll(() => rmSync(top, { recursive: true, force: true }));

describe('serverGit', () => {
  test('is the real git once the lookup answers, and plain git until then', async () => {
    let answer = (_path: string) => {};
    const find = () =>
      new Promise<string>((resolve) => {
        answer = resolve;
      });
    const lookup = resolveServerGit({ ...mac, find });
    expect(serverGit()).toBe('git');
    answer(realGit);
    await lookup;
    expect(serverGit()).toBe(realGit);
  });

  test('is what a git read starts', async () => {
    const repo = join(top, 'Saltmarsh');
    mkdirSync(join(repo, '.git'), { recursive: true });
    resolveCommit(repo, 'HEAD');
    expect(existsSync(ran)).toBe(false);
    await resolveServerGit(mac);
    resolveCommit(repo, 'HEAD');
    expect(existsSync(ran)).toBe(true);
  });

  test('stays plain git when the lookup fails', async () => {
    await resolveServerGit({ ...mac, find: () => Promise.reject(new Error('no developer tools')) });
    expect(serverGit()).toBe('git');
  });

  test('stays plain git when xcrun exits non-zero', async () => {
    const xcrun = script(join(top, 'xcrun-fails'), `echo '${realGit}'; exit 72`);
    await resolveServerGit({ ...mac, find: () => findWithXcrun(xcrun) });
    expect(serverGit()).toBe('git');
  });

  test('stays plain git when xcrun hangs past its timeout', async () => {
    const xcrun = script(join(top, 'xcrun-hangs'), 'exec sleep 60');
    await resolveServerGit({ ...mac, find: () => findWithXcrun(xcrun, 50) });
    expect(serverGit()).toBe('git');
  });

  test('stays plain git when the answer is not trusted', async () => {
    await resolveServerGit({ ...mac, trusted: () => false });
    expect(serverGit()).toBe('git');
  });

  test('goes back to plain git while the path is gone', async () => {
    await resolveServerGit(mac);
    expect(serverGit()).toBe(realGit);
    rmSync(realGit);
    expect(serverGit()).toBe('git');
  });

  test('asks nothing on Linux, or where PATH finds another git', async () => {
    let asked = 0;
    const find = () => {
      asked++;
      return Promise.resolve(realGit);
    };
    await resolveServerGit({ ...mac, find, platform: 'linux' });
    expect(serverGit()).toBe('git');
    await resolveServerGit({ ...mac, find, onPath: () => '/opt/homebrew/bin/git' });
    expect(serverGit()).toBe('git');
    expect(asked).toBe(0);
  });
});

test('xcrun is asked for git, with its lead-writable cache off', async () => {
  const xcrun = script(join(top, 'xcrun-says'), 'echo "$* nocache=$xcrun_nocache"');
  expect(await findWithXcrun(xcrun)).toBe('--find git nocache=1');
});

describe('isTrustedGit', () => {
  const installed = GIT_CANDIDATES.map((c) => c.git).filter((git) => existsSync(git));
  test.skipIf(installed.length === 0)('accepts the gits Apple installs', () => {
    expect(installed.filter(isTrustedGit)).toEqual(installed);
  });

  test('refuses the launcher, a relative path, and a git root does not own', () => {
    expect(isTrustedGit('/usr/bin/git')).toBe(false);
    expect(isTrustedGit('Riverbend/usr/bin/git')).toBe(false);
    expect(isTrustedGit('')).toBe(false);
    expect(isTrustedGit(realGit)).toBe(false);
  });
});
