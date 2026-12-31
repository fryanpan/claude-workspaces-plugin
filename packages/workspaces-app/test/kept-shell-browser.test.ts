/**
 * A page opened before on this device starts from the copy kept on it, and
 * still ends where the server says. `kept-shell-browser-driver.ts` does it in
 * headless Chromium against a real server; these cases read the JSON it
 * prints.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
import type { KeptShellRun } from './kept-shell-browser-reading.ts';

const CHROME = chromeForSuite();
const DRIVER = join(import.meta.dirname, 'kept-shell-browser-driver.ts');
/** Two bundle builds, one launch, three server boots, a dozen page loads. */
const SUITE_MS = 200_000;
const SPAWN_MS = 190_000;

let run: Partial<KeptShellRun> = {};
let steps = '';
/** One step's findings; a driver that stopped before it says where. */
function found<K extends keyof KeptShellRun>(key: K): KeptShellRun[K] {
  const value = run[key];
  if (value === undefined) throw new Error(`the driver stopped before "${key}":\n${steps}`);
  return value;
}

describe.skipIf(CHROME === null)('a page opened before on this device', () => {
  beforeAll(() => {
    const r = spawnSync('bun', [DRIVER], { encoding: 'utf8', timeout: SPAWN_MS });
    steps = r.stderr
      .split('\n')
      .filter((l) => l.startsWith('[kept-shell'))
      .join('\n');
    run = JSON.parse(r.stdout.trim().split('\n').pop() || '{}') as Partial<KeptShellRun>;
  }, SUITE_MS);

  it("shows the doc's text before the server has answered for the page", () => {
    const held = found('held');
    expect(held.text).toContain('The tide table for Harborlight.');
    // Not the worker giving up on a slow server: it never asked for the page
    // on the reader's behalf, only checked beside it.
    expect(held.navigations).toBe(0);
    expect(held.asks).toBe(1);
  });

  it('a refused reader ends on what the server said, after one check and one load', () => {
    expect(found('refused')).toEqual([
      {
        answer: 'a sign-in redirect',
        landed: 'Riverbend sign-in',
        path: '/riverbend/sign-in',
        navigations: 1,
        asks: 1,
      },
      expect.objectContaining({
        answer: 'a 403',
        landed: 'Not on this board',
        navigations: 1,
        asks: 1,
      }),
    ]);
    expect(found('readmitted')).toContain('The tide table for Harborlight.');
  });

  it('a new build is picked up with no notice when nobody has touched the page', () => {
    const deployed = found('deployed');
    expect(deployed.entries).toHaveLength(2);
    expect(deployed.entries[1]).not.toBe(deployed.entries[0]);
    expect(deployed.notice).toBe(false);
    expect(deployed.text).toContain('The tide table for Harborlight.');
  });

  it('a new build waits for the reader when they have typed, and keeps the words', () => {
    const typed = found('typed');
    expect(typed.pages).toBe(1);
    expect(typed.text).toContain('Alice checked it at noon.');
    expect(typed.entries).toHaveLength(2);
    expect(typed.entries[1]).not.toBe(typed.entries[0]);
    expect(typed.textAfterReload).toContain('Alice checked it at noon.');
  });

  it('a code file whose view this device never had loads from the server after a deploy', () => {
    const code = found('code');
    expect(code.text).toContain('Riverbend tide gauge');
    expect(code.navigations).toBe(1);
  });

  it("a board starts from the one kept board page, with its own tasks and no other board's", () => {
    const board = found('board');
    expect(board.shown).toContain('Paint the ferry');
    expect(board.shown).not.toContain('Survey the pilings');
    expect(board.navigations).toBe(0);
    expect(board.title).toContain('Riverbend');
    expect(found('reported')).toBe(true);
  });
});
