/**
 * The chunk deadline in `scripts/test-server.ts`, driven with real child
 * processes: a planted test file that never finishes and starts a process of
 * its own, the way a server test spawns a server. Before the deadline existed
 * such a chunk held a CI job for six hours (run 47870089846).
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type ArmTimer, runWithDeadline } from './run-with-deadline.ts';
import { unfinishedReport } from './test-server.ts';

const temps: string[] = [];
const tmp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'deadline-'));
  temps.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function until(cond: () => boolean, what: string, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** A timer the test fires itself, so nothing races the child's start-up. */
function manualTimer(): { arm: ArmTimer; fire: () => void } {
  let pending: (() => void) | null = null;
  return {
    arm: (fire) => {
      pending = fire;
      return () => {
        pending = null;
      };
    },
    fire: () => pending?.(),
  };
}

/** A file that prints, starts a grandchild that never exits, and never exits itself. */
function plantHang(dir: string): { file: string; pidFile: string } {
  const pidFile = join(dir, 'grandchild.pid');
  const file = join(dir, 'never-finishes.mjs');
  writeFileSync(
    file,
    [
      "import { spawn } from 'node:child_process';",
      "import { writeFileSync } from 'node:fs';",
      "const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
      `writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));`,
      "console.log('partial: the first file passed');",
      'setInterval(() => {}, 1000);',
    ].join('\n'),
  );
  return { file, pidFile };
}

describe('runWithDeadline', () => {
  it('kills a chunk that never finishes, with everything it started, and keeps what it printed', async () => {
    const dir = tmp();
    const { file, pidFile } = plantHang(dir);
    const timer = manualTimer();
    let partial = (): string => '';
    const done = runWithDeadline([process.execPath, file], {
      deadlineMs: 1,
      armTimer: timer.arm,
      onSpawn: (_child, read) => {
        partial = read;
      },
    });
    await until(
      () => existsSync(pidFile) && partial().includes('partial:'),
      'the planted file to start',
    );
    const grandchild = Number(readFileSync(pidFile, 'utf8'));
    expect(alive(grandchild)).toBe(true);

    timer.fire();
    const result = await done;

    expect(result.timedOut).toBe(true);
    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain('partial: the first file passed');
    await until(() => !alive(grandchild), 'the grandchild to be killed');
  }, 30_000);

  it('fires on its own when nobody fires it', async () => {
    const result = await runWithDeadline([process.execPath, '-e', 'setInterval(() => {}, 1000)'], {
      deadlineMs: 200,
    });
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).not.toBe(0);
  }, 30_000);

  it('leaves a chunk that finishes alone, exit code and output intact', async () => {
    const timer = manualTimer();
    const pass = await runWithDeadline(
      [process.execPath, '-e', "console.log('ok'); console.error('warn')"],
      { deadlineMs: 1, armTimer: timer.arm },
    );
    timer.fire(); // cancelled when the chunk closed: firing now must change nothing
    expect(pass).toEqual({ exitCode: 0, output: 'ok\nwarn\n', timedOut: false });

    const fail = await runWithDeadline([process.execPath, '-e', 'process.exit(3)'], {
      deadlineMs: 60_000,
    });
    expect(fail).toEqual({ exitCode: 3, output: '', timedOut: false });
  }, 30_000);
});

describe('unfinishedReport', () => {
  it('names every file the chunk held, then its partial output', () => {
    const text = unfinishedReport(
      ['packages/server/test/a.test.ts', 'packages/server/test/b.test.ts'],
      'a.test.ts:\n(pass) one\n',
      'still running after 600s',
    );
    expect(text).toContain('still running after 600s');
    expect(text).toContain('packages/server/test/a.test.ts');
    expect(text).toContain('packages/server/test/b.test.ts');
    expect(text.endsWith('a.test.ts:\n(pass) one\n')).toBe(true);
  });

  it('says so when the chunk printed nothing', () => {
    expect(unfinishedReport(['x.test.ts'], '', 'this runner got SIGTERM')).toContain(
      'printed nothing',
    );
  });
});
