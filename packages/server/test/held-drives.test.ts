/**
 * The verdict on a drive: when it counts as held, when it is let go, and what
 * a caller is told meanwhile. The drives and the clock are made up here; a
 * server on a held drive is `held-drive.test.ts`.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DriveHeldError, FRESH_MS, HeldDrives, realDeps } from '../src/held-drives.ts';
import { isDataless } from '../src/slow-fs.ts';
import { makeFifo } from './fifo.ts';
import { waitFor } from './wait-for.ts';

const HOME = 1;
const AWAY = 2;

/** `/away` is another drive. Each ask waits for the test to answer it. */
function build() {
  let clock = 1_000_000;
  const gone = new Set<string>();
  const asked: { path: string; answer: (err?: unknown) => void }[] = [];
  const stats: string[] = [];
  const home = { asked: 0, answers: true, answer: () => {} };
  const drives = new HeldDrives({
    device: (path) => {
      stats.push(path);
      if (gone.has(path)) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      return /^\/(away|data\/link)(\/|$)/.test(path) ? AWAY : HOME;
    },
    real: (path) => path.replace('/data/link', '/away/project/linked'),
    ask: (path) => {
      if (path === '/data') {
        home.asked++;
        if (home.answers) return Promise.resolve();
        return new Promise((resolve) => {
          home.answer = resolve;
        });
      }
      return new Promise((resolve, reject) => {
        asked.push({ path, answer: (err) => (err ? reject(err) : resolve()) });
      });
    },
    now: () => clock,
  });
  return { drives, asked, gone, stats, home, tick: (ms: number) => (clock += ms) };
}

let open: HeldDrives | undefined;
const started = () => {
  const made = build();
  open = made.drives;
  made.drives.useHome('/data');
  return made;
};
afterEach(() => open?.reset());

describe('HeldDrives', () => {
  it('holds a drive that does not answer, and every path on it', async () => {
    const { drives, asked } = started();
    expect(drives.held('/away/project/notes.md')).toBe(false);
    expect(asked.map((a) => a.path)).toEqual(['/away/project']);
    await drives.settled();
    expect(drives.held('/away/project/notes.md')).toBe(true);
    expect(drives.held('/away/never/asked/before.md')).toBe(true);
    expect(drives.held('/data/other.md')).toBe(false);
    expect(() => drives.refuse('/away/project')).toThrow(DriveHeldError);
    // Held, it is not waited for again and not asked again.
    expect(drives.settled()).toBeNull();
    expect(asked.length).toBe(1);
  });

  it('does not hold a drive that answers while the machine is late with its own disk', async () => {
    const { drives, asked, home } = started();
    home.answers = false;
    drives.held('/away/a.md');
    const verdict = drives.settled();
    await waitFor(() => home.asked === 1, { describe: 'the data dir to be asked' });
    // Late, and not held: nothing on this machine is answering in time.
    expect(drives.held('/away/a.md')).toBe(false);
    // The two were late together, and its own disk is the quicker one.
    home.answer();
    await Bun.sleep(0);
    expect(drives.held('/away/a.md')).toBe(false);
    asked[0]?.answer();
    await verdict;
    expect(drives.held('/away/a.md')).toBe(false);
  });

  it('holds a drive in the end when its own disk stays late too', async () => {
    const { drives, home } = started();
    home.answers = false;
    drives.held('/away/a.md');
    await drives.settled();
    expect(home.asked).toBe(1);
    expect(drives.held('/away/a.md')).toBe(true);
  });

  it('lets the drive go when the same open returns', async () => {
    const { drives, asked } = started();
    drives.held('/away/a.md');
    await drives.settled();
    expect(drives.held('/away/a.md')).toBe(true);
    asked[0]?.answer();
    await Bun.sleep(0);
    expect(drives.held('/away/a.md')).toBe(false);
    expect(() => drives.refuse('/away/a.md')).not.toThrow();
  });

  it('asks again only when the last answer is old', async () => {
    const { drives, asked, tick } = started();
    drives.held('/away/a.md');
    const first = drives.settled();
    asked[0]?.answer();
    await first;
    expect(drives.settled()).toBeNull();
    tick(FRESH_MS);
    const second = drives.settled();
    const third = drives.settled();
    expect(asked.length).toBe(2);
    asked[1]?.answer();
    await Promise.all([second, third]);
    expect(drives.held('/away/a.md')).toBe(false);
  });

  it('takes an error for an answer', async () => {
    const { drives, asked } = started();
    drives.held('/away/a.md');
    const verdict = drives.settled();
    asked[0]?.answer(Object.assign(new Error('no'), { code: 'EACCES' }));
    await verdict;
    expect(drives.held('/away/a.md')).toBe(false);
    expect(asked.length).toBe(1);
  });

  it('asks a folder higher up when the one it asked is deleted', async () => {
    const { drives, asked, gone, tick } = started();
    drives.held('/away/trees/one/a.md');
    const first = drives.settled();
    asked[0]?.answer();
    await first;
    tick(FRESH_MS);
    gone.add('/away/trees/one').add('/away/trees');
    const verdict = drives.settled();
    asked[1]?.answer(Object.assign(new Error('gone'), { code: 'ENOENT' }));
    await Bun.sleep(0);
    expect(asked.map((a) => a.path)).toEqual(['/away/trees/one', '/away/trees/one', '/away']);
    // The folder that is there does not answer, so the drive is held.
    await verdict;
    expect(drives.held('/away/trees/two.md')).toBe(true);
  });

  it('places a path that does not exist by the nearest folder that does', () => {
    const { drives, asked, gone } = started();
    gone.add('/away/new/folder/a.md').add('/away/new/folder').add('/away/new');
    drives.held('/away/new/folder/a.md');
    expect(asked.map((a) => a.path)).toEqual(['/away']);
  });

  it('asks nothing with one drive, and remembers where a path is', () => {
    const { drives, asked, stats } = started();
    stats.length = 0;
    expect(drives.held('/data/a.md')).toBe(false);
    expect(drives.held('/data/a.md')).toBe(false);
    expect(stats).toEqual(['/data/a.md']);
    expect(asked).toEqual([]);
    expect(drives.settled()).toBeNull();
  });

  it('asks a folder on the other drive for a link to it, and for its top folder', () => {
    const linked = started();
    linked.drives.held('/data/link');
    expect(linked.asked.map((a) => a.path)).toEqual(['/away/project']);
    linked.drives.reset();
    const top = started();
    top.drives.held('/away');
    expect(top.asked.map((a) => a.path)).toEqual(['/away']);
  });

  it('asks the drives it is told of at the start', () => {
    const { drives, asked } = build();
    open = drives;
    drives.useHome('/data', ['/away/home/.claude', '/data/x']);
    expect(asked.map((a) => a.path)).toEqual(['/away/home']);
  });

  it('holds nothing where no server said which drive is its own', () => {
    const { drives, asked } = build();
    expect(drives.held('/away/a.md')).toBe(false);
    expect(asked).toEqual([]);
  });
});

describe('DriveHeldError', () => {
  it('reads as a file whose bytes cannot be had now, and answers 503', async () => {
    const err = new DriveHeldError();
    expect(isDataless(err)).toBe(true);
    const res = err.getResponse();
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toBe('drive-not-answering');
  });
});

describe('the real ask', () => {
  it('takes a pipe in the place of the folder for an answer', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cw-held-drives-'));
    const pipe = join(dir, 'pipe');
    makeFifo(pipe);
    try {
      await expect(realDeps.ask(pipe)).rejects.toThrow();
      await realDeps.ask(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
