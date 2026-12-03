/**
 * Prod's timer that copies project machine leads' token counts to where
 * budget watch reads them (`packages/server/src/machine-burn-timer.ts`).
 *
 * The clock is injected: `every` hands back the tick function, and the test
 * calls it. The real round is driven once against a stand-in `tokens.ts` in a
 * temp checkout, so nothing reaches Fly.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type BurnRow,
  burnRoundFromRepo,
  createMachineBurnTimer,
  findFly,
  parseBurnRows,
  startMachineBurnTimer,
} from '../src/machine-burn-timer.ts';
import { waitFor } from './wait-for.ts';

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const tmp = mkdtempSync(join(tmpdir(), 'machine-burn-timer-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

/** A clock the test turns by hand. */
function clock() {
  let fn: (() => void) | null = null;
  let ms = 0;
  let cancelled = false;
  return {
    every: (f: () => void, m: number) => {
      fn = f;
      ms = m;
      return 'handle';
    },
    cancel: (h: unknown) => {
      cancelled = h === 'handle';
    },
    fire: () => fn?.(),
    get ms() {
      return ms;
    },
    get cancelled() {
      return cancelled;
    },
  };
}

const ok: BurnRow = { project: 'saltmarsh', added: 3, lastFiveHours: 1_250_000 };
const down: BurnRow = {
  project: 'saltmarsh',
  added: 0,
  lastFiveHours: 0,
  error: 'could not read the machine',
};

describe('the machine-burn timer', () => {
  it('runs one round per tick of its clock, and logs one line per round', async () => {
    const c = clock();
    const log: string[] = [];
    let rounds = 0;
    const t = createMachineBurnTimer({
      intervalMs: 15 * 60_000,
      round: async () => {
        rounds++;
        return [ok, { project: 'harborlight', added: 0, lastFiveHours: 0 }];
      },
      log: (l) => log.push(l),
      every: c.every,
      cancel: c.cancel,
    });
    expect(c.ms).toBe(900_000);
    // Nothing runs until the clock turns.
    expect(rounds).toBe(0);
    c.fire();
    await t.tick();
    c.fire();
    await t.tick();
    expect(rounds).toBe(2);
    expect(log).toEqual([
      '[feedback]   machine-burn: saltmarsh +3 turns, 1.3M tokens/5h; harborlight +0 turns, 0.0M tokens/5h',
      '[feedback]   machine-burn: saltmarsh +3 turns, 1.3M tokens/5h; harborlight +0 turns, 0.0M tokens/5h',
    ]);
    t.stop();
    expect(c.cancelled).toBe(true);
  });

  it('never runs two rounds at once', async () => {
    const c = clock();
    let release: (rows: BurnRow[]) => void = () => {};
    let rounds = 0;
    const t = createMachineBurnTimer({
      intervalMs: 1,
      round: () => {
        rounds++;
        return new Promise((r) => {
          release = r;
        });
      },
      log: () => {},
      every: c.every,
      cancel: c.cancel,
    });
    c.fire();
    c.fire();
    const pending = t.tick();
    expect(rounds).toBe(1);
    release([ok]);
    await pending;
    c.fire();
    expect(rounds).toBe(2);
  });

  it('skips quietly while no machine answers, and says so once', async () => {
    const c = clock();
    const log: string[] = [];
    const answers: (BurnRow[] | null | Error)[] = [null, [down], new Error('spawn'), [ok]];
    const t = createMachineBurnTimer({
      intervalMs: 1,
      round: async () => {
        const a = answers.shift() ?? null;
        if (a instanceof Error) throw a;
        return a;
      },
      log: (l) => log.push(l),
      every: c.every,
      cancel: c.cancel,
    });
    for (let i = 0; i < 4; i++) await t.tick();
    expect(log).toEqual([
      '[feedback]   machine-burn: no machine answered; skipping until one does',
      '[feedback]   machine-burn: saltmarsh +3 turns, 1.3M tokens/5h',
    ]);
  });

  it('is off unless prod set an interval', () => {
    const log: string[] = [];
    expect(startMachineBurnTimer(0, tmp, (l) => log.push(l))).toBeNull();
    expect(startMachineBurnTimer(Number.NaN, tmp, (l) => log.push(l))).toBeNull();
    expect(log).toEqual([]);
  });
});

describe('finding fly', () => {
  it('looks on PATH first, then where Homebrew puts it, and answers null with none', () => {
    const have = (set: string[]) => (p: string) => set.includes(p);
    expect(findFly('/a:/b', have(['/b/fly', '/opt/homebrew/bin/fly']))).toBe('/b/fly');
    // Prod's launchd PATH: bun's directory and the system's.
    expect(findFly('/bun:/usr/bin:/bin', have(['/opt/homebrew/bin/fly']))).toBe(
      '/opt/homebrew/bin/fly',
    );
    expect(findFly('/bun', have([]))).toBeNull();
  });
});

describe('the real round', () => {
  it('runs tokens.ts burn --json from the checkout, with fly on its PATH, and reads its rows', async () => {
    const repo = join(tmp, 'repo');
    mkdirSync(join(repo, 'infra', 'project-machine'), { recursive: true });
    // The stand-in prints what it was given, a line a handoff pull might
    // print, and one result per line as --json does.
    writeFileSync(
      join(repo, 'infra', 'project-machine', 'tokens.ts'),
      `console.log('handoff: nothing new');
console.log(JSON.stringify({ project: 'args', added: process.argv.slice(2).join(' ') === 'burn --json' ? 1 : 0, lastFiveHours: process.env.PATH.startsWith('/fly-dir:') ? 1 : 0 }));
console.log(JSON.stringify(${JSON.stringify(ok)}));
console.log('{"project": 5}');
`,
    );
    const rows = await burnRoundFromRepo(repo, '/fly-dir/fly')();
    expect(rows).toEqual([{ project: 'args', added: 1, lastFiveHours: 1 }, ok]);
  });

  it('kills the round and what it started past the timeout, and calls a failed run a failed round', async () => {
    const repo = join(tmp, 'repo-hung');
    mkdirSync(join(repo, 'infra', 'project-machine'), { recursive: true });
    const pidFile = join(repo, 'grandchild.pid');
    // As tokens.ts waits on a hung fly ssh: a child of its own, then nothing.
    writeFileSync(
      join(repo, 'infra', 'project-machine', 'tokens.ts'),
      `const c = Bun.spawn(['sleep', '1000']);
require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));
await new Promise(() => {});
`,
    );
    expect(await burnRoundFromRepo(repo, '/fly-dir/fly', 1500)()).toBeNull();
    const grandchild = Number(readFileSync(pidFile, 'utf8'));
    expect(grandchild).toBeGreaterThan(0);
    await waitFor(() => !alive(grandchild), { timeout: 5_000, describe: 'the hung fly gone' });

    writeFileSync(join(repo, 'infra', 'project-machine', 'tokens.ts'), 'process.exit(1);\n');
    expect(await burnRoundFromRepo(repo, '/fly-dir/fly')()).toBeNull();
  });

  it('reads only well-formed rows', () => {
    expect(
      parseBurnRows(`${JSON.stringify(down)}\nnot json\nnull\n{"project":"x","added":"1"}`),
    ).toEqual([down]);
  });
});
