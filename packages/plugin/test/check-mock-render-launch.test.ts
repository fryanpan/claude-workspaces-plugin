/**
 * The mock render check the building-a-mock skill ships, where no browser is
 * needed: it refuses bad input, and it says what happened when Chrome does not
 * come up, which a shell script stands in for. What it says about real mocks
 * is `check-mock-render.test.ts`.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const CHECK = join(import.meta.dirname, '../skills/building-a-mock/check-mock-render.mjs');

describe('the check refuses to run on bad input, without launching anything', () => {
  it('exits 2 and prints usage when no url is given', () => {
    const r = spawnSync('node', [CHECK], { encoding: 'utf8' });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('--url must be an http(s) address');
  });

  it('exits 2 on a malformed size', () => {
    const r = spawnSync('node', [CHECK, '--url', 'http://127.0.0.1:1/', '--sizes', '430'], {
      encoding: 'utf8',
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('bad size "430"');
  });
});

describe('a Chrome that does not come up', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  /** Runs the check on a stand-in Chrome: `body` is shell, where `$n` is which
   *  launch this is and `$prof` the profile it was given. `launchMs` has to
   *  outlast a shell's start on a loaded runner wherever `$n` matters. */
  const checkWith = (body: string, launchMs: number) => {
    const dir = mkdtempSync(join(tmpdir(), 'cw-fake-chrome-'));
    dirs.push(dir);
    const bin = join(dir, 'chrome');
    const count = join(dir, 'launches');
    writeFileSync(
      bin,
      `#!/bin/sh
for a in "$@"; do case "$a" in --user-data-dir=*) prof="\${a#--user-data-dir=}";; esac; done
echo x >> '${count}'; n=$(wc -l < '${count}')
${body}
`,
      { mode: 0o755 },
    );
    const args = ['--url', 'http://127.0.0.1:1/', '--chrome', bin];
    args.push('--launch-timeout', String(launchMs));
    const r = spawnSync('node', [CHECK, ...args], { encoding: 'utf8' });
    const launches = existsSync(count) ? readFileSync(count, 'utf8').trim().split('\n').length : 0;
    return { ...r, launches };
  };

  it('is started again once when it says nothing, and the second one is used', () => {
    const r = checkWith(
      `[ "$n" -le 1 ] && exec sleep 60
printf '1\\n/devtools/browser/fake\\n' > "$prof/DevToolsActivePort"
exec sleep 60`,
      6_000,
    );
    expect(r.launches).toBe(2);
    expect(r.stderr).toContain('relaunching it once');
    // Nothing listens on the port the stand-in names, so the check stops at
    // connecting to it: past the launch.
    expect(r.stderr).not.toContain('never came up');
    expect(r.status).toBe(2);
  }, 60_000);

  it('fails after two silent launches, and says so', () => {
    // Silent however late the shell starts, so no launch is counted here.
    const r = checkWith('exec sleep 60', 300);
    expect(r.stderr).toContain('no DevTools port in 300ms, on its second launch');
    expect(r.status).toBe(2);
  }, 60_000);

  it('is not started again when it exited, and the exit is named', () => {
    const r = checkWith('exit 3', 30_000);
    expect(r.launches).toBe(1);
    expect(r.stderr).toContain('it exited (3)');
    expect(r.status).toBe(2);
  }, 60_000);
});
