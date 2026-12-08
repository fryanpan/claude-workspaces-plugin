/**
 * A stuck lead on its machine (`infra/project-machine/lead-stuck.ts`, run by
 * `lead.sh supervise`).
 *
 * Two halves. The verdict: a session is stuck only when its own transcript
 * shows it owes a reply, past the window, on a record written since it
 * started; idle and waiting on a tool are never stuck. The supervisor, on the
 * stubs and the pretend clock of `project-machine-lead.test.ts`, with the
 * real `lead-stuck.ts` behind the `bun` stub: a stuck session is ended, its
 * process killed when it ignores the hangup, and started again resuming its
 * conversation; three stuck ends in a row, with no reply between, stop it.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { type ChildProcess, spawn } from 'node:child_process';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseHealth } from '../../../infra/project-machine/lead-ops.ts';
import { checkFolder, judge } from '../../../infra/project-machine/lead-stuck.ts';
import { BASH, lines, machineDir, stubs } from './project-machine-harness.ts';
import { waitFor } from './wait-for.ts';

const leadScript = join(machineDir, 'lead.sh');
const scratch = mkdtempSync(join(tmpdir(), 'machine-lead-stuck-'));
const children: ChildProcess[] = [];
afterAll(() => {
  for (const c of children) {
    try {
      // A group whose every process has gone answers ESRCH.
      if (c.pid) process.kill(-c.pid, 'SIGKILL');
    } catch {}
  }
  rmSync(scratch, { recursive: true, force: true });
});

const iso = (s: number) => new Date(s * 1000).toISOString();
const rec = (type: string, s: number, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type, timestamp: iso(s), ...extra });
const MIN = 60_000;
const START = 1_000_000;

describe('the verdict on a transcript', () => {
  const at = (s: number) => s * 1000;

  it('is stuck only when a reply is owed past the window', () => {
    const owed = [rec('assistant', START + 10), rec('user', START + 20)];
    // POSITIVE CONTROL: the same lines read stuck once the window has passed.
    expect(judge(owed, at(START), at(START + 20) + 30 * MIN, 30 * MIN)).toBe('stuck');
    expect(judge(owed, at(START), at(START + 20) + 29 * MIN, 30 * MIN)).toBe('waiting');
  });

  it('never calls an idle lead or one waiting on a tool stuck, however long ago', () => {
    const idle = [rec('user', START + 10), rec('assistant', START + 20)];
    expect(judge(idle, at(START), at(START) + 1000 * MIN, 30 * MIN)).toBe('answered');
    // A tool call, then nothing: a long tool, or a person yet to allow it.
    const toolCall = [
      rec('user', START + 10),
      rec('assistant', START + 20, { message: { content: [{ type: 'tool_use' }] } }),
    ];
    expect(judge(toolCall, at(START), at(START) + 1000 * MIN, 30 * MIN)).toBe('answered');
  });

  it('counts only the session’s own records since it started', () => {
    const lines = [rec('user', START - 100)];
    expect(judge(lines, at(START), at(START) + 1000 * MIN, 30 * MIN)).toBe('quiet');
    // A subagent's record and Claude Code's own note are not the session's turn.
    const side = [
      rec('assistant', START + 5),
      rec('user', START + 10, { isSidechain: true }),
      rec('user', START + 11, { isMeta: true }),
      'not json',
      rec('summary', START + 12),
    ];
    expect(judge(side, at(START), at(START) + 1000 * MIN, 30 * MIN)).toBe('answered');
  });

  it('owes no reply to an interrupt, a refused tool, a slash command or a compact', () => {
    const user = (content: unknown, extra: Record<string, unknown> = {}) =>
      rec('user', START + 20, { message: { role: 'user', content }, ...extra });
    const late = at(START) + 1000 * MIN;
    // POSITIVE CONTROL: a channel event and a tool's result, in Claude Code's
    // own shapes, are owed a reply.
    for (const owed of [
      user('<channel source="claude-workspaces" event="comment">look at this</channel>'),
      user([{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }]),
    ]) {
      expect(judge([rec('assistant', START + 10), owed], at(START), late, 30 * MIN)).toBe('stuck');
    }
    for (const none of [
      user([{ type: 'text', text: '[Request interrupted by user]' }]),
      user([{ type: 'text', text: '[Request interrupted by user for tool use]' }]),
      user(
        [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_2',
            is_error: true,
            content:
              "The user doesn't want to proceed with this tool use. The tool use was rejected.",
          },
        ],
        { toolUseResult: 'User rejected tool use' },
      ),
      user('<command-name>/context</command-name>\n<command-message>context</command-message>'),
      user('<local-command-stdout>Context usage: 40%</local-command-stdout>'),
      user('This session is being continued from a previous conversation.', {
        isCompactSummary: true,
      }),
    ]) {
      expect(judge([rec('assistant', START + 10), none], at(START), late, 30 * MIN)).toBe(
        'answered',
      );
    }
  });

  it('reads the newest main transcript in the folder, and calls a missing one quiet', () => {
    const dir = mkdtempSync(join(scratch, 'convo-'));
    expect(checkFolder(join(dir, 'none'), START, START + 9999, 60)).toBe('quiet');
    writeFileSync(join(dir, 'old.jsonl'), `${rec('assistant', START + 1)}\n`);
    // An hour older than anything written next, so the two never tie.
    const hourAgo = new Date(Date.now() - 3_600_000);
    utimesSync(join(dir, 'old.jsonl'), hourAgo, hourAgo);
    // A subagent's transcript lives in a subfolder and is not read.
    mkdirSync(join(dir, 'sess', 'subagents'), { recursive: true });
    writeFileSync(join(dir, 'sess', 'subagents', 'a.jsonl'), `${rec('user', START + 3)}\n`);
    expect(checkFolder(dir, START, START + 9999, 60)).toBe('answered');
    const newer = join(dir, 'new.jsonl');
    writeFileSync(newer, `${rec('user', START + 2)}\n`);
    expect(checkFolder(dir, START, START + 9999, 60)).toBe('stuck');
  });
});

/** The supervisor on the pretend clock, with the real stuck check behind the bun stub. */
function supervisor() {
  const s = stubs(scratch, '0', ['mkdir', 'ln'], {
    sleep: `echo "$1" >> "$CLOCK.sleeps"; echo $(( $(cat "$CLOCK") + $1 )) > "$CLOCK.$$"; /bin/mv "$CLOCK.$$" "$CLOCK"; exec /bin/sleep 0.01`,
    date: `if [ "$1" = +%s ]; then cat "$CLOCK"; else exec /bin/date "$@"; fi`,
    // The image's path, /app, is this checkout's on the test machine.
    bun: `case "$1" in */lead-stuck.ts) shift; exec "$REAL_BUN" "$MACHINE_DIR/lead-stuck.ts" "$@";; esac
exit 0`,
    // coreutils timeout, as far as lead.sh uses it, on the real clock.
    timeout: `t=$1; shift
"$@" & p=$!
( /bin/sleep "$t"; kill "$p" 2>/dev/null ) </dev/null >/dev/null 2>&1 & w=$!
wait "$p"; s=$?
kill "$w" 2>/dev/null
exit $s`,
    // Claude Code whose event loop is stuck: the hangup tmux sends is lost.
    // The arguments are logged before the pid, as the harness's stub does:
    // the case waits for a pid and then reads the arguments, and with the pid
    // first a loaded runner read the previous session's line.
    claude: `echo "$*" >> "$LOG/.claude-argv"; echo $$ >> "$LOG/.claude-pids"
trap '' TERM HUP
exec /bin/sleep 1000`,
  });
  const clock = join(s.log, '.clock');
  writeFileSync(clock, `${START}\n`);
  const home = join(s.root, 'home', 'lead');
  mkdirSync(home, { recursive: true });
  const leadRoot = join(s.volume, 'lead');
  const out: string[] = [];
  /** A supervisor on these stubs; a second one finds the first one's session. */
  const launch = () => {
    const c = spawn(BASH as string, [leadScript, 'supervise'], {
      env: {
        PATH: `${s.bin}:/usr/bin:/bin`,
        HOME: home,
        CLOCK: clock,
        LOG: s.log,
        REAL_BUN: process.execPath,
        MACHINE_DIR: machineDir,
        CW_LEAD_ROOT: leadRoot,
        CW_AGENT_NAME: 'riverbend-lead',
        CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat-fixture-riverbend-lead',
        CW_LEAD_STUCK_AFTER: '60',
      },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(c);
    c.stdout?.on('data', (d: Buffer) => out.push(d.toString()));
    c.stderr?.on('data', (d: Buffer) => out.push(d.toString()));
    return c;
  };
  const child = launch();
  const work = join(leadRoot, 'work');
  const convo = join(leadRoot, 'claude-projects', work.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(convo, { recursive: true });
  const transcript = join(convo, 'session-riverbend.jsonl');
  const now = () => Number(readFileSync(clock, 'utf8'));
  /** A record written now, on the pretend clock. */
  const write = (type: string) => appendFileSync(transcript, `${rec(type, now())}\n`);
  const pids = () => lines(s.log, '.claude-pids').map(Number);
  const text = () => out.join('');
  const raw = () => readFileSync(join(leadRoot, 'lead-health.json'), 'utf8');
  const health = () => {
    try {
      return JSON.parse(raw());
    } catch {
      return null;
    }
  };
  return { ...s, child, launch, now, write, pids, text, health, raw };
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe.skipIf(BASH === null)('the supervisor and a stuck session', () => {
  it('leaves an idle session alone, and ends and restarts one that owes a reply', async () => {
    const sup = supervisor();
    await waitFor(() => sup.pids().length === 1, { timeout: 10_000, describe: 'the session' });
    // POSITIVE CONTROL: the check runs and reads the transcript; a session
    // whose newest record is its own reply is idle, however long.
    sup.write('user');
    sup.write('assistant');
    const since = sup.now();
    await waitFor(() => sup.now() - since >= 300, {
      timeout: 15_000,
      describe: 'five idle minutes on the pretend clock',
    });
    expect(sup.pids()).toHaveLength(1);

    // A channel event reaches the session and no reply is ever written.
    sup.write('user');
    await waitFor(() => sup.pids().length === 2, {
      timeout: 15_000,
      describe: 'a second session',
    });
    const [first] = sup.pids() as [number];
    expect(sup.text()).toContain('the session owes a reply and has written none for 60s');
    // Its process ignored the hangup, and was killed.
    expect(sup.text()).toContain("the session's process outlived its session; killing it");
    await waitFor(() => !alive(first), { timeout: 5_000, describe: 'the stuck process gone' });
    // The new session resumes the conversation.
    expect(lines(sup.log, '.claude-argv').at(-1)).toBe(
      `--plugin-dir /app/packages/plugin --continue --add-dir ${join(sup.volume, 'lead', 'board-events')} --dangerously-load-development-channels plugin:claude-workspaces@inline`,
    );
    await waitFor(() => sup.health()?.why === 'restarted after it was stuck', {
      timeout: 5_000,
      describe: 'the health file',
    });
    expect(sup.health()).toMatchObject({ state: 'running', restarts: 1 });
    // What the supervisor writes is what machine:lead status reads.
    expect(parseHealth(`cw-lead-health-start\n${sup.raw()}`)).toMatchObject({
      state: 'running',
      why: 'restarted after it was stuck',
      restarts: 1,
    });
  }, 45_000);

  it('judges a session it took over from a killed supervisor from when that session started', async () => {
    const sup = supervisor();
    await waitFor(() => sup.pids().length === 1, { timeout: 10_000, describe: 'the session' });
    // Owed a reply, then the supervisor is killed before it looks.
    sup.write('user');
    process.kill(sup.child.pid as number, 'SIGKILL');
    await waitFor(() => !alive(sup.child.pid as number), { timeout: 5_000, describe: 'it gone' });
    sup.launch();
    await waitFor(() => sup.text().includes('session already running; watching it'), {
      timeout: 10_000,
      describe: 'a new supervisor taking the session over',
    });
    await waitFor(() => sup.pids().length === 2, {
      timeout: 15_000,
      describe: 'the inherited stuck session restarted',
    });
    expect(sup.text()).toContain('the session owes a reply and has written none for 60s');
  }, 45_000);

  it('stops after three stuck ends in a row, and says it is down', async () => {
    const sup = supervisor();
    for (let n = 1; n <= 3; n++) {
      await waitFor(() => sup.pids().length === n, {
        timeout: 15_000,
        describe: `session ${n}`,
      });
      // Owed a reply in each session, written after that session started.
      sup.write('user');
      if (n < 3) {
        await waitFor(() => sup.pids().length === n + 1, {
          timeout: 15_000,
          describe: `session ${n} ended stuck`,
        });
      }
    }
    await waitFor(() => sup.health()?.state === 'down', {
      timeout: 15_000,
      describe: 'the supervisor to give up',
    });
    expect(sup.health()).toMatchObject({ why: 'stuck 3 times in a row', restarts: 2 });
    expect(parseHealth(`cw-lead-health-start\n${sup.raw()}`)?.state).toBe('down');
    expect(sup.text()).toContain('DOWN: stuck 3 times in a row');
    const since = sup.now();
    await waitFor(() => sup.now() - since >= 300, {
      timeout: 15_000,
      describe: 'five minutes on the pretend clock',
    });
    expect(sup.pids()).toHaveLength(3);
    expect(sup.child.exitCode).toBeNull();
  }, 60_000);
});
