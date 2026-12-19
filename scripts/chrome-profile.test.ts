/**
 * A removed profile stays removed: no process that could write it back is left
 * when the cleanup returns, and none but this launch's own is ever killed.
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { profileUsers } from './chrome-profile.ts';
import { chromeWithLateHelper } from './chrome-standin.ts';
import { killAndRemove, launchChrome, stopBrowser } from './headless-chrome.ts';

const dirs: string[] = [];
const pids: number[] = [];

afterEach(() => {
  for (const pid of pids.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(what: string, ok: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!ok()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe.skipIf(process.platform === 'win32')('a helper that outlives Chrome', () => {
  it.each([
    ['stopBrowser', stopBrowser],
    ['killAndRemove', killAndRemove],
  ] as const)(
    '%s leaves no helper to write the profile back',
    async (_, stop) => {
      const dir = mkdtempSync(join(tmpdir(), 'cw-late-helper-'));
      dirs.push(dir);
      const chrome = chromeWithLateHelper(dir);
      const b = await launchChrome(
        chrome.bin,
        (p) => ['--headless=new', `--user-data-dir=${p}`],
        10_000,
        `latehelper${process.pid}`,
      );
      dirs.push(b.profile);
      const helper = chrome.helperPid();
      if (!b.proc.pid || !helper) throw new Error('the stand-in did not start its helper');
      pids.push(b.proc.pid, helper);
      // Positive control: both are up, and there is a profile to write back.
      expect(isAlive(helper)).toBe(true);
      expect(existsSync(b.profile)).toBe(true);

      await stop(b.proc, b.profile);
      // The helper ends either way: killed, or done once it wrote the profile.
      await waitFor('the helper to end', () => !isAlive(helper));
      expect(existsSync(b.profile)).toBe(false);
    },
    60_000,
  );
});

describe('profileUsers', () => {
  const profile = '/tmp/cw-ui-shot-mine-abc123';

  it('names every process of this launch that can still write', () => {
    const listing = [
      `  11 Ssl  /opt/chrome --headless=new --user-data-dir=${profile} about:blank`,
      `  12 S    /opt/chrome --type=utility --user-data-dir=${profile} --lang=en-US`,
      `  13 S    /opt/crashpad --database=${profile}/Crashpad --url=x`,
    ].join('\n');
    expect(profileUsers(listing, profile)).toEqual([11, 12, 13]);
  });

  it('leaves every other process alone', () => {
    const listing = [
      '21 S /opt/chrome --headless=new --user-data-dir=/tmp/cw-ui-shot-theirs-abc123',
      `22 S /opt/chrome --user-data-dir=${profile}4`, // a longer name, not a path inside
      '23 S /Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      `24 S tail -f ${profile}/chrome_debug.log`,
      '25 Z [chrome] <defunct>',
      `26 Z /opt/chrome --user-data-dir=${profile}`,
      `${process.pid} S node --user-data-dir=${profile}`,
    ].join('\n');
    expect(profileUsers(listing, profile)).toEqual([]);
  });

  it('names nothing for a path that is not a throwaway profile', () => {
    expect(
      profileUsers('31 S /opt/chrome --user-data-dir=/home/alice/chrome', '/home/alice/chrome'),
    ).toEqual([]);
  });
});
