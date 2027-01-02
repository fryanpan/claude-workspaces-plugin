/** What the account-menu driver's parts share: a log line, a poll, a real
 *  click, the open menu, and a repo for the diff page. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Cdp, sleep, withTimeout } from '../../../scripts/headless-chrome.ts';
import { OPENER, SIGN_OUT } from './account-menu-probes.ts';

export const step = (what: string): void => {
  process.stderr.write(`[account-menu-driver] ${what}\n`);
};

export async function until<T>(
  what: string,
  read: () => Promise<T | null>,
  ms = 30_000,
): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // A read during a navigation throws; the next one reaches the new page.
    const v = await withTimeout(read(), 10_000, what).catch((e: Error) => {
      if (e.message.includes('did not finish')) step(e.message);
      return null;
    });
    if (v !== null && v !== undefined && v !== false) return v;
    await sleep(100);
  }
  throw new Error(`never happened: ${what}`);
}

export async function openUrl(t: Cdp, url: string): Promise<void> {
  const loaded = t.once('Page.loadEventFired');
  await withTimeout(t.send('Page.navigate', { url }), 30_000, `${url} to open`);
  await withTimeout(loaded, 30_000, `${url} to load`);
}

export async function click(t: Cdp, expr: string, what: string): Promise<void> {
  const at = await until(
    what,
    async () =>
      t.evaluate(
        `(() => { const e = ${expr}; if (!e) return null; const r = __am.box(e); return { x: r.x + r.w / 2, y: r.y + r.h / 2 }; })()`,
      ) as Promise<{ x: number; y: number } | null>,
  );
  for (const type of ['mousePressed', 'mouseReleased']) {
    await t.send('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount: 1 });
  }
}

export async function openMenu(t: Cdp): Promise<void> {
  const isOpen = async () => t.evaluate(`!!__am.find('${SIGN_OUT}') || null`);
  // A page that is still starting can move the opener between the read of its
  // place and the click, so a click that opened nothing is made again.
  for (let tries = 1; tries < 4; tries++) {
    await click(t, OPENER, 'the account opener');
    if (await until('the sign-out item', isOpen, 5_000).catch(() => null)) return;
    step(`click ${tries} on the account opener opened nothing`);
  }
  await click(t, OPENER, 'the account opener');
  await until('the sign-out item', isOpen);
}

/** What the second commit of `tideRepo` adds. */
export const DIFF_WORDS = 'harborlight';

/** A repo under `dir` whose two commits differ in one line of one file. */
export function tideRepo(dir: string): { repo: string; base: string; target: string } {
  const repo = join(dir, 'tide-repo');
  mkdirSync(repo);
  const git = (...args: string[]): string =>
    execFileSync(
      'git',
      ['-C', repo, '-c', 'user.name=Alice', '-c', 'user.email=alice@example.invalid', ...args],
      { encoding: 'utf8' },
    ).trim();
  const commit = (port: string): string => {
    writeFileSync(join(repo, 'dock.js'), `const port = '${port}';\nexport { port };\n`);
    git('add', '.');
    git('commit', '-q', '-m', port);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  const base = commit('riverbend');
  return { repo, base, target: commit(DIFF_WORDS) };
}
