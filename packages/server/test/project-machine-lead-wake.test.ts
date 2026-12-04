/**
 * The lead's supervisor wakes the session for board events by typing one
 * fixed line into its terminal (`wake_if_news` in
 * infra/project-machine/lead.sh). The relay keeps the events in
 * `$CW_LEAD_ROOT/board-inbox.md` (packages/mcp/src/relay/pane-wake.ts); here
 * a test writes that file itself, and plays the session by writing its
 * screen (`.pane`) and its transcript.
 *
 * Nothing real runs: `claude` and `tmux` are stubs from
 * `project-machine-harness.ts`, the keys typed are recorded in `.keys`, and
 * `sleep` and `date` share a pretend clock, as in
 * `project-machine-lead-supervisor.test.ts`.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BASH, lines, machineDir, stubs } from './project-machine-harness.ts';
import { waitFor } from './wait-for.ts';

const WORDS = ['Alice: is the Saltmarsh survey filed?', 'Bob answered the Riverbend item'];
const PERMISSION = 'Bash command\n  git push\n\nDo you want to proceed?\n❯ 1. Yes\n  2. No\n';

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
  const events = join(lead, 'board-events');
  const work = join(lead, 'work');
  const convo = join(lead, 'claude-projects', work.replace(/[^a-zA-Z0-9]/g, '-'));
  const transcript = join(convo, 'session-riverbend.jsonl');
  const wakeLine = `New board activity: read each file in ${events} you have not read yet, oldest first, and act on each event in it.`;
  return {
    ...s,
    inbox: join(lead, 'board-inbox.md'),
    events,
    wakeLine,
    typedWake: [`-l ${wakeLine}`, 'Enter'],
    eventFiles: () => (existsSync(events) ? readdirSync(events).sort() : []),
    keys: () => lines(s.log, '.keys'),
    polls: () => lines(s.log, '.clock.sleeps').filter((l) => l === '5').length,
    now: () => Number(readFileSync(clock, 'utf8')),
    text: () => out.join(''),
    started: () => lines(s.log, '.claude-pids').length === 1,
    /** One transcript record, as Claude Code appends it. */
    record: (type: 'user' | 'assistant', content: unknown) => {
      mkdirSync(convo, { recursive: true });
      appendFileSync(transcript, `${JSON.stringify({ type, message: { role: type, content } })}\n`);
    },
  };
}
type Sup = ReturnType<typeof supervisor>;

const block = (words: string) => `### 2026-12-04T03:15:26Z event=thread.created\n\n${words}\n\n`;
const pollsGo = async (sup: Sup, n: number) => {
  const seen = sup.polls();
  await waitFor(() => sup.polls() >= seen + n, { timeout: 15_000, describe: `${n} polls` });
};
/** The session takes the typed line: it reaches the model as a user record. */
const takeWake = (sup: Sup) => sup.record('user', sup.wakeLine);

describe.skipIf(BASH === null)('the supervisor wakes the lead for board events', () => {
  it('waits for a burst to stop, types the fixed line once, and never the board’s words', async () => {
    const sup = supervisor();
    await waitFor(sup.started, { timeout: 10_000, describe: 'the session' });
    writeFileSync(sup.inbox, block(WORDS[0] as string));
    appendFileSync(sup.inbox, block(WORDS[1] as string));
    // The inbox keeps growing across many polls: no wake may come until it
    // stops. A supervisor that woke on any non-empty reading would split
    // this burst into several files and several wakes.
    const grower = spawnSync(
      '/bin/bash',
      [
        '-c',
        'for i in $(seq 1 150); do echo "note $i" >> "$1"; /bin/sleep 0.003; done',
        'grow',
        sup.inbox,
      ],
      { timeout: 20_000 },
    );
    expect(grower.status).toBe(0);
    await waitFor(() => sup.keys().length === 2, { timeout: 10_000, describe: 'the wake' });
    expect(sup.keys()).toEqual(sup.typedWake);
    const files = sup.eventFiles();
    expect(files).toHaveLength(1);
    const moved = readFileSync(join(sup.events, files[0] as string), 'utf8');
    for (const w of [...WORDS, 'note 1\n', 'note 150\n']) expect(moved).toContain(w);
    for (const w of WORDS) expect(sup.keys().join('\n')).not.toContain(w);
    expect(existsSync(sup.inbox)).toBe(false);
    expect(statSync(sup.events).mode & 0o777).toBe(0o700);

    // The session takes it: nothing more is typed, even past the retype window.
    takeWake(sup);
    const since = sup.now();
    await waitFor(() => sup.now() - since >= 200, { timeout: 15_000, describe: '200s' });
    expect(sup.keys()).toHaveLength(2);

    // A later event is a second wake, in a file of its own; the first file stays.
    writeFileSync(sup.inbox, block('Riverbend assigned the lead a task'));
    await waitFor(() => sup.keys().length === 4, { timeout: 10_000, describe: 'a second wake' });
    expect(sup.eventFiles()).toHaveLength(2);
  }, 60_000);

  it('types nothing while the inbox is empty', async () => {
    const sup = supervisor();
    await waitFor(sup.started, { timeout: 10_000, describe: 'the session' });
    writeFileSync(sup.inbox, '');
    await pollsGo(sup, 4);
    expect(sup.keys()).toEqual([]);
    expect(sup.eventFiles()).toEqual([]);
  }, 30_000);

  it('types nothing while a permission prompt is on screen', async () => {
    const sup = supervisor();
    await waitFor(sup.started, { timeout: 10_000, describe: 'the session' });
    writeFileSync(join(sup.log, '.pane'), PERMISSION);
    writeFileSync(sup.inbox, block(WORDS[0] as string));
    await waitFor(() => sup.eventFiles().length === 1, { timeout: 10_000, describe: 'the move' });
    await pollsGo(sup, 6);
    // Enter here would have chosen "1. Yes" for the owner.
    expect(sup.keys()).toEqual([]);
    rmSync(join(sup.log, '.pane'));
    await waitFor(() => sup.keys().length === 2, { timeout: 10_000, describe: 'the wake' });
    expect(sup.keys()).toEqual(sup.typedWake);
  }, 30_000);

  it('types nothing while the model’s newest message is a tool call', async () => {
    const sup = supervisor();
    await waitFor(sup.started, { timeout: 10_000, describe: 'the session' });
    // A tool call waiting on a person (or on the tool): the transcript's view
    // of a permission prompt or a question, whatever the screen shows.
    sup.record('assistant', [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} }]);
    writeFileSync(sup.inbox, block(WORDS[0] as string));
    await waitFor(() => sup.eventFiles().length === 1, { timeout: 10_000, describe: 'the move' });
    await pollsGo(sup, 6);
    expect(sup.keys()).toEqual([]);
    sup.record('user', [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'done' }]);
    sup.record('assistant', [{ type: 'text', text: 'Pushed.' }]);
    await waitFor(() => sup.keys().length === 2, { timeout: 10_000, describe: 'the wake' });
  }, 30_000);

  it('keeps a wake owed until the transcript shows it, and never deletes a file', async () => {
    const sup = supervisor();
    await waitFor(sup.started, { timeout: 10_000, describe: 'the session' });
    // tmux refuses, as for a session that just ended: the events stay moved.
    writeFileSync(join(sup.log, '.keys-fail'), '');
    writeFileSync(sup.inbox, block(WORDS[0] as string));
    await waitFor(() => sup.text().includes('could not type the wake line'), {
      timeout: 10_000,
      describe: 'a refused wake',
    });
    expect(sup.eventFiles()).toHaveLength(1);
    rmSync(join(sup.log, '.keys-fail'));
    await waitFor(() => sup.keys().length === 2, { timeout: 10_000, describe: 'the retry' });
    // Typed, but never seen by the model (a session restarting, say): it is
    // typed again after the retype window, and not before.
    const typedAt = sup.now();
    await waitFor(() => sup.keys().length === 4, { timeout: 15_000, describe: 'the retype' });
    expect(sup.now() - typedAt).toBeGreaterThanOrEqual(120);
    takeWake(sup);
    // Many wakes later, every file is still there.
    for (let n = 2; n <= 4; n++) {
      writeFileSync(sup.inbox, block(`note ${n}`));
      await waitFor(() => sup.eventFiles().length === n, {
        timeout: 10_000,
        describe: `file ${n}`,
      });
    }
  }, 60_000);
});
