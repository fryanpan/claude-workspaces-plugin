/**
 * The lead's supervisor wakes the session for board events by typing one
 * fixed line into its terminal (`wake_if_news` in
 * infra/project-machine/lead.sh). The relay keeps the events in
 * `$CW_LEAD_ROOT/board-inbox.md` (packages/mcp/src/relay/pane-wake.ts); here
 * a test writes that file itself.
 *
 * Nothing real runs: `claude` and `tmux` are stubs from
 * `project-machine-harness.ts`, the keys typed are recorded in `.keys`, and
 * `sleep` and `date` share a pretend clock, as in
 * `project-machine-lead-supervisor.test.ts`.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { type ChildProcess, spawn } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BASH, lines, machineDir, stubs } from './project-machine-harness.ts';
import { waitFor } from './wait-for.ts';

const WAKE_LINE =
  'New board activity: read each file in .board-events/ you have not read yet, oldest first, and act on each event in it.';
const WORDS = ['Alice: is the Saltmarsh survey filed?', 'Bob answered the Riverbend item'];

const scratch = mkdtempSync(join(tmpdir(), 'machine-lead-wake-'));
const children: ChildProcess[] = [];
afterAll(() => {
  for (const c of children) if (c.pid && c.exitCode === null) process.kill(-c.pid, 'SIGKILL');
  rmSync(scratch, { recursive: true, force: true });
});

function supervisor() {
  const s = stubs(scratch, '0', ['mkdir', 'ln'], {
    sleep: `echo "$1" >> "$CLOCK.sleeps"; echo $(( $(cat "$CLOCK") + $1 )) > "$CLOCK.$$"; /bin/mv "$CLOCK.$$" "$CLOCK"; exec /bin/sleep 0.01`,
    date: `if [ "$1" = +%s ]; then cat "$CLOCK"; else exec /bin/date "$@"; fi`,
  });
  const clock = join(s.log, '.clock');
  writeFileSync(clock, '1000000\n');
  const home = join(s.root, 'home', 'lead');
  mkdirSync(home, { recursive: true });
  const lead = join(s.volume, 'lead');
  const child = spawn(BASH as string, [join(machineDir, 'lead.sh'), 'supervise'], {
    env: {
      PATH: `${s.bin}:/usr/bin:/bin`,
      HOME: home,
      CLOCK: clock,
      CW_LEAD_ROOT: lead,
      CW_AGENT_NAME: 'riverbend-lead',
      CW_LEAD_STUCK_AFTER: '0',
      CW_LEAD_DIALOG_WAIT: '1',
    },
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  const out: string[] = [];
  child.stdout?.on('data', (d: Buffer) => out.push(d.toString()));
  child.stderr?.on('data', (d: Buffer) => out.push(d.toString()));
  const polls = () => lines(s.log, '.clock.sleeps').filter((l) => l === '5').length;
  const keys = () => lines(s.log, '.keys');
  const events = join(lead, 'work', '.board-events');
  const eventFiles = () => (existsSync(events) ? readdirSync(events).sort() : []);
  return {
    ...s,
    inbox: join(lead, 'board-inbox.md'),
    events,
    eventFiles,
    keys,
    polls,
    text: () => out.join(''),
    started: () => lines(s.log, '.claude-pids').length === 1,
  };
}

const block = (words: string) => `### 2026-12-04T03:15:26Z event=thread.created\n\n${words}\n\n`;

describe.skipIf(BASH === null)('the supervisor wakes the lead for board events', () => {
  it('types the one fixed line once for a burst, and never the board’s words', async () => {
    const sup = supervisor();
    await waitFor(sup.started, { timeout: 10_000, describe: 'the session' });
    // A burst: three events, written as the relay writes them, one append
    // each. A wake needs two polls 5s apart to read the same size, so it
    // cannot fall between them.
    writeFileSync(sup.inbox, block(WORDS[0] as string));
    appendFileSync(sup.inbox, block(WORDS[1] as string));
    appendFileSync(sup.inbox, block('A third note'));
    await waitFor(() => sup.text().includes('woke the session for new board events'), {
      timeout: 10_000,
      describe: 'the wake',
    });
    expect(sup.keys()).toEqual([`-l ${WAKE_LINE}`, 'Enter']);
    // The words went to the file the session reads, and none to the terminal.
    const files = sup.eventFiles();
    expect(files).toHaveLength(1);
    const moved = readFileSync(join(sup.events, files[0] as string), 'utf8');
    for (const w of [...WORDS, 'A third note']) {
      expect(moved).toContain(w);
      expect(sup.keys().join('\n')).not.toContain(w);
    }
    expect(existsSync(sup.inbox)).toBe(false);

    // Nothing new: polls go by and nothing more is typed.
    const after = sup.polls();
    await waitFor(() => sup.polls() >= after + 4, { timeout: 10_000, describe: 'four polls' });
    expect(sup.keys()).toHaveLength(2);

    // A later event is a second wake, in a file of its own.
    writeFileSync(sup.inbox, block('Riverbend assigned the lead a task'));
    await waitFor(() => sup.keys().length === 4, { timeout: 10_000, describe: 'a second wake' });
    expect(sup.keys().slice(2)).toEqual([`-l ${WAKE_LINE}`, 'Enter']);
    expect(sup.eventFiles()).toHaveLength(2);
  }, 30_000);

  it('types nothing while the inbox is empty or absent', async () => {
    const sup = supervisor();
    await waitFor(sup.started, { timeout: 10_000, describe: 'the session' });
    writeFileSync(sup.inbox, '');
    const seen = sup.polls();
    await waitFor(() => sup.polls() >= seen + 4, { timeout: 10_000, describe: 'four polls' });
    expect(sup.keys()).toEqual([]);
    expect(sup.eventFiles()).toEqual([]);
  }, 30_000);

  it('types the line again at the next poll when tmux refuses it', async () => {
    const sup = supervisor();
    await waitFor(sup.started, { timeout: 10_000, describe: 'the session' });
    writeFileSync(join(sup.log, '.keys-fail'), '');
    writeFileSync(sup.inbox, block(WORDS[0] as string));
    await waitFor(() => sup.text().includes('could not type the wake line'), {
      timeout: 10_000,
      describe: 'a refused wake',
    });
    // The events were moved and are not lost: the wake is still owed.
    expect(sup.eventFiles()).toHaveLength(1);
    rmSync(join(sup.log, '.keys-fail'));
    await waitFor(() => sup.keys().length === 2, { timeout: 10_000, describe: 'the retried wake' });
    expect(sup.keys()).toEqual([`-l ${WAKE_LINE}`, 'Enter']);
    expect(sup.eventFiles()).toHaveLength(1);
  }, 30_000);

  it('waits while the channel prompt is on screen, then wakes', async () => {
    const sup = supervisor();
    await waitFor(sup.started, { timeout: 10_000, describe: 'the session' });
    // A prompt that ignores its answer, so it stays until the test clears it.
    writeFileSync(join(sup.log, '.pane-sticks'), '');
    writeFileSync(join(sup.log, '.pane'), ' WARNING: Loading development channels\n');
    writeFileSync(sup.inbox, block(WORDS[0] as string));
    const seen = sup.polls();
    await waitFor(() => sup.polls() >= seen + 4, { timeout: 10_000, describe: 'four polls' });
    expect(sup.keys().filter((k) => k !== 'Enter')).toEqual([]);
    rmSync(join(sup.log, '.pane'));
    await waitFor(() => sup.keys().includes(`-l ${WAKE_LINE}`), {
      timeout: 10_000,
      describe: 'the wake once the prompt is gone',
    });
  }, 30_000);
});
