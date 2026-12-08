/**
 * The lead's supervisor (`infra/project-machine/lead.sh supervise`), on its
 * own, as the lead user would run it: a killed session comes back within a
 * minute, a session that cannot start is backed off and then stopped, and
 * the stop is reported in the log and in `lead-health.json`.
 *
 * Nothing real runs: `claude`, `tmux` and the rest are stubs from
 * `project-machine-harness.ts`, and `sleep` and `date` share a pretend clock,
 * which each sleep moves on by its length, so a ten-minute wait takes
 * milliseconds. The stuck check has a file of its own
 * (`project-machine-lead-stuck.test.ts`).
 */
import { afterAll, afterEach, describe, expect, it } from 'bun:test';
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BASH,
  PRETEND_DATE,
  PRETEND_SLEEP,
  killGroups,
  lines,
  machineDir,
  readRecords,
  stubs,
} from './project-machine-harness.ts';
import { waitFor } from './wait-for.ts';

const leadScript = join(machineDir, 'lead.sh');
const LEAD_TOKEN = 'sk-ant-oat-fixture-riverbend-lead';
// The board's events reach the session only on this channel.
const CHANNEL = ' --dangerously-load-development-channels plugin:claude-workspaces@inline';

const scratch = mkdtempSync(join(tmpdir(), 'machine-lead-sup-'));
const children: ChildProcess[] = [];
afterEach(() => killGroups(children));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** Started in a process group of its own, so everything it starts can be stopped. */
function start(
  args: string[],
  env: Record<string, string>,
): { child: ChildProcess; out: string[] } {
  const child = spawn(BASH as string, args, {
    env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  const out: string[] = [];
  child.stdout?.on('data', (d: Buffer) => out.push(d.toString()));
  child.stderr?.on('data', (d: Buffer) => out.push(d.toString()));
  return { child, out };
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** lead.sh supervise on its own, as the lead user would run it, on the pretend clock. */
function supervisor(extra: Record<string, string> = {}) {
  const s = stubs(scratch, '0', ['mkdir', 'ln'], { sleep: PRETEND_SLEEP, date: PRETEND_DATE });
  const clock = join(s.log, '.clock');
  writeFileSync(clock, '1000000\n');
  const home = join(s.root, 'home', 'lead');
  mkdirSync(home, { recursive: true });
  const run = start([leadScript, 'supervise'], {
    PATH: `${s.bin}:/usr/bin:/bin`,
    HOME: home,
    CLOCK: clock,
    CW_LEAD_ROOT: join(s.volume, 'lead'),
    CW_AGENT_NAME: 'riverbend-lead',
    CLAUDE_CODE_OAUTH_TOKEN: LEAD_TOKEN,
    // The stuck check has a file of its own (project-machine-lead-stuck.test.ts).
    CW_LEAD_STUCK_AFTER: '0',
    ...extra,
  });
  const pids = () => lines(s.log, '.claude-pids').map(Number);
  const delays = () =>
    [...run.out.join('').matchAll(/starting it again in (\d+)s/g)].map((m) => Number(m[1]));
  const now = () => Number(readFileSync(clock, 'utf8'));
  return { ...s, ...run, home, pids, delays, now };
}

describe.skipIf(BASH === null)('the lead supervisor', () => {
  it('starts a killed session again within a minute, and stops it on TERM', async () => {
    const sup = supervisor();
    await waitFor(() => sup.pids().length === 1, {
      timeout: 10_000,
      describe: 'the first session',
    });
    // The first boot has no conversation, so it starts fresh.
    const argvs = () =>
      readRecords(sup.log)
        .recs.filter((r) => r.argv.startsWith('claude '))
        .map((r) => r.argv);
    // The board events folder (wake_if_news), given to the session to read.
    const events = ` --add-dir ${join(sup.volume, 'lead', 'board-events')}`;
    expect(argvs()).toEqual([`claude --plugin-dir /app/packages/plugin${events}${CHANNEL}`]);
    // The session wrote its conversation where Claude Code keeps one for
    // its working folder; the restart resumes it.
    const work = join(sup.volume, 'lead', 'work');
    const convo = join(sup.volume, 'lead', 'claude-projects', work.replace(/[^a-zA-Z0-9]/g, '-'));
    mkdirSync(convo, { recursive: true });
    writeFileSync(join(convo, 'session-riverbend.jsonl'), '{}\n');
    const [first] = sup.pids() as [number];
    process.kill(first, 'SIGKILL');
    await waitFor(() => sup.pids().length === 2, { timeout: 10_000, describe: 'a second session' });
    await waitFor(() => argvs().length === 2, { timeout: 10_000, describe: 'its record' });
    expect(argvs()).toContain(
      `claude --plugin-dir /app/packages/plugin --continue${events}${CHANNEL}`,
    );
    // The 5s check, then the first wait: inside a minute.
    expect(sup.delays()).toEqual([5]);
    expect(existsSync(join(sup.home, '.claude', 'projects'))).toBe(true);

    const [, second] = sup.pids() as [number, number];
    expect(alive(second)).toBe(true);
    process.kill(sup.child.pid as number, 'SIGTERM');
    await waitFor(() => !alive(second), {
      timeout: 10_000,
      describe: 'the session to stop with it',
    });
  }, 30_000);

  // The prompt tests look for 10 pretend seconds rather than 60, so the
  // give-up cases finish well inside their timeout on a loaded runner.
  // The dialog as Claude Code draws it (its words from the 2.1.336 binary).
  const PROMPT = [
    ' WARNING: Loading development channels',
    '',
    ' --dangerously-load-development-channels is for local channel development only.',
    ' Please use --channels to run a list of approved channels.',
    '',
    ' Channels: plugin:claude-workspaces@inline',
    '',
    ' ❯ 1. I am using this for local development',
    '   2. Exit',
    '',
    ' Enter to confirm · Esc to cancel',
    '',
  ].join('\n');
  const healthOf = (sup: ReturnType<typeof supervisor>) =>
    JSON.parse(readFileSync(join(sup.volume, 'lead', 'lead-health.json'), 'utf8'));

  it('confirms the development channel prompt when it appears after the session starts', async () => {
    // A long look: the pretend clock runs it out in well under a second of
    // real time, and this case ends when the prompt is confirmed.
    const sup = supervisor({ CW_LEAD_DIALOG_WAIT: '600' });
    await waitFor(() => sup.pids().length === 1, { timeout: 10_000, describe: 'the session' });
    writeFileSync(join(sup.log, '.pane'), PROMPT);
    await waitFor(() => sup.out.join('').includes('confirmed the development channel prompt'), {
      timeout: 20_000,
      describe: 'the prompt to be confirmed',
    });
    expect(lines(sup.log, '.keys')).toEqual(['Enter']);
    expect(existsSync(join(sup.log, '.pane'))).toBe(false);
    expect(healthOf(sup).why).toBe('supervisor started');
  }, 40_000);

  it('answers again while the prompt stays, and says so in its health if it never clears', async () => {
    const sup = supervisor({ CW_LEAD_DIALOG_WAIT: '10' });
    writeFileSync(join(sup.log, '.pane-sticks'), '');
    writeFileSync(join(sup.log, '.pane'), PROMPT);
    await waitFor(() => healthOf(sup).why === 'the development channel prompt was not answered', {
      timeout: 20_000,
      describe: 'the unanswered prompt in lead-health.json',
    });
    expect(healthOf(sup).state).toBe('running');
    expect(lines(sup.log, '.keys').length).toBeGreaterThan(1);
    expect(lines(sup.log, '.keys').every((k) => k === 'Enter')).toBe(true);
    // The script logs before it writes the health file, but the log reaches
    // this process through a pipe, which can be read after the file is.
    await waitFor(
      () => sup.out.join('').includes('the development channel prompt is still on screen'),
      { timeout: 5_000, describe: 'the log line saying the prompt is still on screen' },
    );
  }, 40_000);

  // The dialog's words still on the screen, from a resumed conversation that
  // quotes them, while a permission prompt waits at the bottom: an Enter
  // would approve the tool.
  it('sends nothing while a permission prompt is on screen, whatever else is', async () => {
    const sup = supervisor({ CW_LEAD_DIALOG_WAIT: '10' });
    const permission =
      'Bash command\n  git push\n\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n';
    writeFileSync(join(sup.log, '.pane'), `${PROMPT}${permission}`);
    await waitFor(() => sup.out.join('').includes('no development channel prompt within 10s'), {
      timeout: 20_000,
      describe: 'the look to be given up',
    });
    expect(lines(sup.log, '.keys')).toEqual([]);
  }, 40_000);

  it('sends nothing when the dialog’s words are not the prompt at the bottom', async () => {
    const sup = supervisor({ CW_LEAD_DIALOG_WAIT: '10' });
    // The conversation quotes the dialog, then goes on; the input prompt is last.
    const later = Array.from({ length: 6 }, (_, i) => `⏺ Riverbend step ${i + 1} done.`);
    writeFileSync(join(sup.log, '.pane'), `${PROMPT}${later.join('\n')}\n───\n> \n───\n`);
    await waitFor(() => sup.out.join('').includes('no development channel prompt within 10s'), {
      timeout: 20_000,
      describe: 'the look to be given up',
    });
    expect(lines(sup.log, '.keys')).toEqual([]);
  }, 40_000);

  it('sends nothing when there is no prompt', async () => {
    const sup = supervisor({ CW_LEAD_DIALOG_WAIT: '10' });
    await waitFor(() => sup.out.join('').includes('no development channel prompt within 10s'), {
      timeout: 20_000,
      describe: 'the look to be given up',
    });
    expect(lines(sup.log, '.keys')).toEqual([]);
    expect(sup.pids()).toHaveLength(1);
  }, 40_000);

  it('backs off a session that cannot start, then stops and says it is down', async () => {
    const sup = supervisor();
    writeFileSync(join(sup.log, '.claude-exits'), '');
    const health = () => {
      try {
        return JSON.parse(readFileSync(join(sup.volume, 'lead', 'lead-health.json'), 'utf8'));
      } catch {
        return null;
      }
    };
    await waitFor(() => health()?.state === 'down', {
      timeout: 15_000,
      describe: 'the supervisor to give up',
    });
    // Doubling to a 50s cap, then no seventh start: the sixth quick end in a
    // row is the bound.
    // The health file can be read before the log line's pipe is.
    await waitFor(
      () => sup.out.join('').includes('DOWN: the session ended 6 times in a row, each within 300s'),
      { timeout: 5_000, describe: 'the DOWN log line' },
    );
    expect(sup.delays()).toEqual([5, 10, 20, 40, 50]);
    expect(health()).toMatchObject({
      state: 'down',
      why: 'the session ended 6 times in a row, each within 300s',
      restarts: 5,
    });
    // The clock runs on past the old ten-minute retry, and nothing is started.
    const since = sup.now();
    await waitFor(() => sup.now() - since >= 700, {
      timeout: 15_000,
      describe: 'ten minutes on the pretend clock',
    });
    expect(sup.pids()).toHaveLength(6);
    expect(sup.child.exitCode).toBeNull();
  }, 45_000);

  it('resets the count of quick ends once a session lasts', async () => {
    const sup = supervisor();
    // Three quick ends, then a session that stays.
    writeFileSync(join(sup.log, '.claude-exits'), '3\n');
    await waitFor(() => sup.pids().length === 4, {
      timeout: 15_000,
      describe: 'three quick ends, then a session that stays',
    });
    // The pid file can be read before the log line's pipe is.
    await waitFor(() => sup.delays().length === 3, { timeout: 5_000, describe: 'three waits' });
    expect(sup.delays()).toEqual([5, 10, 20]);
    const ended = sup.delays().length;
    const since = sup.now();
    await waitFor(() => sup.now() - since >= 400, {
      timeout: 15_000,
      describe: 'the session to last five minutes',
    });
    // Still the same session: no end was logged while the clock ran on.
    expect(sup.delays().length).toBe(ended);
    expect(
      JSON.parse(readFileSync(join(sup.volume, 'lead', 'lead-health.json'), 'utf8')).state,
    ).toBe('running');
    process.kill(sup.pids().at(-1) as number, 'SIGKILL');
    await waitFor(() => sup.delays().length > ended, { timeout: 10_000, describe: 'the end' });
    expect(sup.delays().at(-1)).toBe(5);
  }, 45_000);
});
