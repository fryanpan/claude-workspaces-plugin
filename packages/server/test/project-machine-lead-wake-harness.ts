/**
 * A project machine's lead supervisor (`lead.sh supervise`) on a pretend clock,
 * with a transcript and a screen the test writes. Shared by
 * `project-machine-lead-wake.test.ts` and
 * `project-machine-lead-input-box.test.ts`.
 */
import { afterAll, afterEach } from 'bun:test';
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

export const WORDS = ['Alice: is the Saltmarsh survey filed?', 'Bob answered the Riverbend item'];
export const PERMISSION =
  'Bash command\n  git push\n\nDo you want to proceed?\n❯ 1. Yes\n  2. No\n';

export const iso = (s: number) => new Date(s * 1000).toISOString();
const mdFiles = (dir: string) =>
  existsSync(dir)
    ? readdirSync(dir)
        .filter((n) => n.endsWith('.md'))
        .sort()
    : [];

/** Starts supervisors in a folder of the test file's own; ends them after each test. */
export function wakeFixture(): () => Sup {
  const scratch = mkdtempSync(join(tmpdir(), 'machine-lead-wake-'));
  const children: ChildProcess[] = [];
  afterEach(() => killGroups(children));
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));
  return () => supervisor(scratch, children);
}

function supervisor(scratch: string, children: ChildProcess[]) {
  const s = stubs(scratch, '0', ['mkdir', 'ln'], {
    // While the file .clock.burst holds a count n, each of the next n polls
    // finds one more line ("note 1", "note 2", ...) in an inbox that has any.
    // The line is written in the sleep before the poll, so the inbox grows
    // between every two readings however slow the machine is.
    sleep: `${PRETEND_SLEEP}
if [ "$1" = 5 ] && [ -e "$CLOCK.burst" ] && [ -s "$CW_LEAD_ROOT/board-inbox.md" ]; then
  read -r n i < "$CLOCK.burst"
  if [ "$((i + 0))" -lt "$n" ]; then
    echo "note $((i + 1))" >> "$CW_LEAD_ROOT/board-inbox.md"
    set +C; echo "$n $((i + 1))" > "$CLOCK.burst"
  fi
fi
exit 0`,
    date: PRETEND_DATE,
    // The image's path, /app, is this checkout's on the test machine.
    // While .wake-check-fails or .idle-check-fails exists, that check cannot run.
    bun: `case "$1" in
  */lead-wake.ts) [ -e "$CLOCK.wake-check-fails" ] && exit 1 ;;
  */lead-idle.ts) [ -e "$CLOCK.idle-check-fails" ] && exit 1 ;;
  *) exit 0 ;;
esac
s=$1; shift; exec "$REAL_BUN" "$MACHINE_DIR/\${s##*/}" "$@"`,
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
    transcript,
    eventFiles: () => mdFiles(events),
    /** Batches whose fate is not decided yet. */
    queued: () => mdFiles(join(lead, 'board-queue')),
    /** Batches that need nothing more. */
    settled: () => mdFiles(join(lead, 'board-delivered')),
    keys: () => lines(s.log, '.keys'),
    polls: () => lines(s.log, '.clock.sleeps').filter((l) => l === '5').length,
    now: () => Number(readFileSync(clock, 'utf8')),
    text: () => out.join(''),
    started: () => lines(s.log, '.claude-pids').length === 1,
    /** One transcript record as given, stamped with the pretend clock's time. */
    raw: (rec: Record<string, unknown>) => {
      mkdirSync(convo, { recursive: true });
      const timestamp = iso(Number(readFileSync(clock, 'utf8')));
      appendFileSync(transcript, `${JSON.stringify({ timestamp, ...rec })}\n`);
    },
    /** One turn record, as Claude Code appends it; a reply carries its stop reason. */
    record: (type: 'user' | 'assistant', content: unknown, stop_reason?: string) => {
      mkdirSync(convo, { recursive: true });
      const message = { role: type, content, ...(stop_reason ? { stop_reason } : {}) };
      const timestamp = iso(Number(readFileSync(clock, 'utf8')));
      appendFileSync(transcript, `${JSON.stringify({ type, message, timestamp })}\n`);
    },
  };
}
export type Sup = ReturnType<typeof supervisor>;

export const block = (words: string) =>
  `### 2026-12-04T03:15:26Z event=thread.created\n\n${words}\n\n`;
export const pollsGo = async (sup: Sup, n: number) => {
  const seen = sup.polls();
  await waitFor(() => sup.polls() >= seen + n, { timeout: 15_000, describe: `${n} polls` });
};
/** The session takes the typed line: it reaches the model as a user record, and the model answers. */
export const takeWake = (sup: Sup) => {
  sup.record('user', sup.wakeLine);
  sup.record('assistant', [{ type: 'text', text: 'Read them.' }], 'end_turn');
};
