/**
 * The lead's supervisor wakes the session for board events by typing one
 * fixed line into its terminal (`wake_if_news` in
 * infra/project-machine/lead.sh). The relay keeps the events in
 * `$CW_LEAD_ROOT/board-inbox.md` (packages/mcp/src/relay/pane-wake.ts); here
 * a test writes that file itself, and plays the session by writing its
 * screen (`.pane`) and its transcript.
 *
 * Nothing real runs but the idle check: `claude` and `tmux` are stubs from
 * `project-machine-harness.ts`, the keys typed are recorded in `.keys`, and
 * `sleep` and `date` share a pretend clock, as in
 * `project-machine-lead-supervisor.test.ts`. The `bun` stub runs the real
 * `lead-idle.ts`, which reads the transcript the test writes.
 */
import { afterAll, afterEach, describe, expect, it } from 'bun:test';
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
import { turnState } from '../../../infra/project-machine/lead-idle.ts';
import {
  BASH,
  PRETEND_DATE,
  PRETEND_SLEEP,
  killGroups,
  lines,
  machineDir,
  stubs,
} from './project-machine-harness.ts';
import { waitFor } from './wait-for.ts';

const WORDS = ['Alice: is the Saltmarsh survey filed?', 'Bob answered the Riverbend item'];
const PERMISSION = 'Bash command\n  git push\n\nDo you want to proceed?\n❯ 1. Yes\n  2. No\n';

const scratch = mkdtempSync(join(tmpdir(), 'machine-lead-wake-'));
const children: ChildProcess[] = [];
afterEach(() => killGroups(children));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function supervisor() {
  const s = stubs(scratch, '0', ['mkdir', 'ln'], {
    // While the file .paced exists, each poll also waits 10ms of real time,
    // for a case that races a writer on the real clock.
    sleep: `${PRETEND_SLEEP}; [ -e "$CLOCK.paced" ] && exec /bin/sleep 0.01; exit 0`,
    date: PRETEND_DATE,
    // The image's path, /app, is this checkout's on the test machine.
    bun: `case "$1" in */lead-idle.ts) shift; exec "$REAL_BUN" "$MACHINE_DIR/lead-idle.ts" "$@";; esac
exit 0`,
    // coreutils timeout, as far as lead.sh uses it, on the real clock.
    timeout: `t=$1; shift
"$@" & p=$!
( /bin/sleep "$t"; kill "$p" 2>/dev/null ) </dev/null >/dev/null 2>&1 & w=$!
wait "$p"; s=$?
kill "$w" 2>/dev/null
exit $s`,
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
      REAL_BUN: process.execPath,
      MACHINE_DIR: machineDir,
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
    /** One transcript record, as Claude Code appends it; a reply carries its stop reason. */
    record: (type: 'user' | 'assistant', content: unknown, stop_reason?: string) => {
      mkdirSync(convo, { recursive: true });
      const message = { role: type, content, ...(stop_reason ? { stop_reason } : {}) };
      appendFileSync(transcript, `${JSON.stringify({ type, message })}\n`);
    },
  };
}
type Sup = ReturnType<typeof supervisor>;

const block = (words: string) => `### 2026-12-04T03:15:26Z event=thread.created\n\n${words}\n\n`;
const pollsGo = async (sup: Sup, n: number) => {
  const seen = sup.polls();
  await waitFor(() => sup.polls() >= seen + n, { timeout: 15_000, describe: `${n} polls` });
};
/** The session takes the typed line: it reaches the model as a user record, and the model answers. */
const takeWake = (sup: Sup) => {
  sup.record('user', sup.wakeLine);
  sup.record('assistant', [{ type: 'text', text: 'Read them.' }], 'end_turn');
};

describe.skipIf(BASH === null)('the supervisor wakes the lead for board events', () => {
  it('waits for a burst to stop, types the fixed line once, and never the board’s words', async () => {
    const sup = supervisor();
    // Paced, so two polls span more real time than one gap in the writer
    // below; unpaced, they can fall inside one gap and split the burst.
    const paced = join(sup.log, '.clock.paced');
    writeFileSync(paced, '');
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
    rmSync(paced);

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

  it('types nothing until the model has ended its turn', async () => {
    const sup = supervisor();
    await waitFor(sup.started, { timeout: 10_000, describe: 'the session' });
    // A tool call waiting on a person (or on the tool): the transcript's view
    // of a permission prompt or a question, whatever the screen shows.
    sup.record(
      'assistant',
      [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} }],
      'tool_use',
    );
    writeFileSync(sup.inbox, block(WORDS[0] as string));
    await waitFor(() => sup.eventFiles().length === 1, { timeout: 10_000, describe: 'the move' });
    await pollsGo(sup, 6);
    expect(sup.keys()).toEqual([]);
    // The tool returned and the model is working on its next step: the
    // screen is clear, and a permission prompt may open at any moment.
    sup.record('user', [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'done' }]);
    await pollsGo(sup, 6);
    expect(sup.keys()).toEqual([]);
    // A block of the reply that is not its end is still working.
    sup.record('assistant', [{ type: 'thinking', thinking: '' }], 'tool_use');
    await pollsGo(sup, 6);
    expect(sup.keys()).toEqual([]);
    sup.record('assistant', [{ type: 'text', text: 'Pushed.' }], 'end_turn');
    await waitFor(() => sup.keys().length === 2, { timeout: 10_000, describe: 'the wake' });
    expect(sup.keys()).toEqual(sup.typedWake);
  }, 45_000);

  it('says in its health when a wake waits on a session that never reads idle', async () => {
    const sup = supervisor();
    await waitFor(sup.started, { timeout: 10_000, describe: 'the session' });
    // A reply cut off at its token limit: not an end_turn, so never idle.
    sup.record('assistant', [{ type: 'text', text: 'Riverbend' }], 'max_tokens');
    writeFileSync(sup.inbox, block(WORDS[0] as string));
    await waitFor(() => sup.eventFiles().length === 1, { timeout: 10_000, describe: 'the move' });
    const health = () => {
      try {
        return JSON.parse(readFileSync(join(sup.events, '..', 'lead-health.json'), 'utf8'));
      } catch {
        return null;
      }
    };
    // Not at once: only past the retype window.
    expect(health()?.why).not.toBe('a board wake is owed and the session is not idle');
    await waitFor(() => health()?.why === 'a board wake is owed and the session is not idle', {
      timeout: 15_000,
      describe: 'the owed wake in lead-health.json',
    });
    expect(sup.keys()).toEqual([]);
    // The session ends a turn: the wake is typed, and the health says so.
    sup.record('assistant', [{ type: 'text', text: 'Done.' }], 'end_turn');
    await waitFor(() => sup.keys().length === 2, { timeout: 10_000, describe: 'the wake' });
    await waitFor(() => health()?.why === 'the owed board wake was typed', {
      timeout: 10_000,
      describe: 'the cleared health',
    });
  }, 45_000);

  it('clears the line unsent when a menu opens while it is typed, and keeps the wake owed', async () => {
    const sup = supervisor();
    await waitFor(sup.started, { timeout: 10_000, describe: 'the session' });
    writeFileSync(join(sup.log, '.pane-on-type'), PERMISSION);
    writeFileSync(sup.inbox, block(WORDS[0] as string));
    await waitFor(() => sup.text().includes('cleared it unsent, and the wake stays owed'), {
      timeout: 10_000,
      describe: 'the cleared line',
    });
    // Enter here would have chosen "1. Yes" for the owner.
    expect(sup.keys()).toEqual([`-l ${sup.wakeLine}`, 'C-u']);
    await pollsGo(sup, 4);
    expect(sup.keys()).toHaveLength(2);
    // The owner answers the prompt and the model ends its turn: the wake
    // that was owed is typed, at once rather than after the retype window.
    rmSync(join(sup.log, '.pane'));
    sup.record('assistant', [{ type: 'text', text: 'Done.' }], 'end_turn');
    await waitFor(() => sup.keys().length === 4, { timeout: 10_000, describe: 'the wake' });
    expect(sup.keys().slice(2)).toEqual(sup.typedWake);
    expect(sup.eventFiles()).toHaveLength(1);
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
    await waitFor(() => sup.keys().length === 4, { timeout: 15_000, describe: 'the retype' });
    // Read off the pretend clock as each Enter was sent, not when the test looked.
    const enters = lines(sup.log, '.keys-at')
      .filter((l) => l.endsWith(' Enter'))
      .map((l) => Number(l.split(' ')[0]));
    expect(enters).toHaveLength(2);
    expect((enters[1] as number) - (enters[0] as number)).toBeGreaterThanOrEqual(120);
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

describe('whether the model has ended its turn (lead-idle.ts)', () => {
  const line = (type: string, message: unknown, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ type, message, ...extra });
  const reply = (stop_reason: string | null, content: unknown[] = [{ type: 'text', text: 'ok' }]) =>
    line('assistant', { role: 'assistant', content, stop_reason });
  const prompt = line('user', { role: 'user', content: 'Riverbend asked a question' });
  const result = line('user', {
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'done' }],
  });

  it('is idle only on a reply that ended the turn', () => {
    // POSITIVE CONTROL: the end of a turn reads idle.
    expect(turnState([prompt, reply('end_turn')])).toBe('idle');
    expect(turnState([prompt, reply('tool_use', [{ type: 'tool_use', id: 'toolu_1' }])])).toBe(
      'busy',
    );
    expect(turnState([reply('end_turn'), prompt])).toBe('busy');
    expect(turnState([reply('tool_use', [{ type: 'tool_use' }]), result])).toBe('busy');
    expect(turnState([result, reply('tool_use', [{ type: 'thinking' }])])).toBe('busy');
    expect(turnState([result, reply(null)])).toBe('busy');
  });

  it('is busy on a tool call whatever its stop reason says', () => {
    expect(turnState([reply('end_turn', [{ type: 'tool_use', id: 'toolu_1' }])])).toBe('busy');
    // A stop reason quoted inside a tool's input is not the message's.
    const quoted = line('assistant', {
      role: 'assistant',
      content: [{ type: 'tool_use', input: { stop_reason: 'end_turn' } }],
      stop_reason: 'tool_use',
    });
    expect(turnState([quoted])).toBe('busy');
  });

  it('reads the other ends of a turn as idle, and skips records that are not turns', () => {
    // Unknown is busy: a tail with no turn records at all.
    expect(turnState([])).toBe('busy');
    expect(turnState(['{"type":"queue-operation"}', 'not json'])).toBe('busy');
    const interrupt = line('user', { role: 'user', content: '[Request interrupted by user]' });
    expect(turnState([result, interrupt])).toBe('idle');
    const apiError = line(
      'assistant',
      { role: 'assistant', content: [] },
      { isApiErrorMessage: true },
    );
    expect(turnState([prompt, apiError])).toBe('idle');
    // A subagent's reply, a note, or a line that is not JSON leaves the session as it was.
    const sub = line('assistant', { content: [], stop_reason: 'end_turn' }, { isSidechain: true });
    const note = line('user', { content: 'note' }, { isMeta: true });
    expect(turnState([result, sub, note, '{"type":"progress"}', 'not json'])).toBe('busy');
  });
});
