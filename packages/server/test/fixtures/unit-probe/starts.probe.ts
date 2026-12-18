/**
 * One way of starting a program per case, named by CW_PROBE_START, for
 * `unit-preload.test.ts`. Each swallows the error, as server code does.
 */
import { it } from 'bun:test';
import { execFile, execFileSync, execSync, spawn, spawnSync } from 'node:child_process';

const WAYS: Record<string, () => unknown> = {
  'Bun.spawn': () => Bun.spawn(['git', '--version']),
  'Bun.spawnSync': () => Bun.spawnSync({ cmd: ['/usr/bin/git', '--version'] }),
  'Bun.$': () => Bun.$`git --version`.quiet(),
  spawn: () => spawn('git', ['--version']).on('error', () => {}),
  spawnSync: () => spawnSync('git', ['--version']),
  execSync: () => execSync('git --version'),
  execFile: () => execFile('git', ['--version'], () => {}),
  execFileSync: () => execFileSync('git', ['--version']),
};

it('starts a program', async () => {
  try {
    await WAYS[process.env.CW_PROBE_START ?? '']?.();
  } catch {
    // Server code that cannot run git carries on without it.
  }
});
