/**
 * Whether the lead is at work, as the machine's release check asks it
 * (`infra/project-machine/release-lead.ts`): read from a lead folder written
 * here the way Claude Code and `lead.sh` write it, at a time the test sets.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { EXIT, QUIET_MS, leadState } from '../../../infra/project-machine/release-lead.ts';
import { machineDir } from './project-machine-harness.ts';

const scratch = mkdtempSync(join(tmpdir(), 'machine-release-lead-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);
const MINUTE = 60_000;
/** The session started an hour before NOW. */
const STARTED = NOW - 60 * MINUTE;

const at = (ms: number) => ({ timestamp: new Date(ms).toISOString() });
const turn = (stop_reason: string, content: unknown[] = [{ type: 'text', text: 'Filed.' }]) => ({
  type: 'assistant',
  message: { role: 'assistant', content, stop_reason },
});
const user = (content: unknown, toolUseResult?: unknown) => ({
  type: 'user',
  message: { role: 'user', content },
  ...(toolUseResult ? { toolUseResult } : {}),
});
const launched = (toolUseResult: unknown) =>
  user([{ type: 'tool_result', content: 'started' }], toolUseResult);
const note = (id: string, status: string | null) => ({
  type: 'queue-operation',
  operation: 'enqueue',
  content: `<task-notification>\n<task-id>${id}</task-id>\n${status ? `<status>${status}</status>\n` : ''}<summary>Saltmarsh</summary>\n</task-notification>`,
});

/** A lead folder whose transcript holds `records`, a minute apart, the last ten minutes before NOW. */
function lead(records: object[], opts: { endedAt?: number } = {}) {
  const root = mkdtempSync(join(scratch, 'lead-'));
  const convo = join(root, 'claude-projects', join(root, 'work').replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(convo, { recursive: true });
  writeFileSync(join(root, 'session-started'), `${STARTED / 1000}\n`);
  const end = opts.endedAt ?? NOW - 10 * MINUTE;
  /** A file that last changed at `when`. */
  const file = (path: string, text: string, when: number) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    utimesSync(path, when / 1000, when / 1000);
  };
  const transcript = join(convo, 'session-riverbend.jsonl');
  if (records.length > 0) {
    const text = records
      .map((r, i) => JSON.stringify({ ...r, ...at(end - (records.length - 1 - i) * MINUTE) }))
      .join('\n');
    file(transcript, `${text}\n`, end);
  }
  return { root, convo, file, state: (now = NOW) => leadState(root, now, () => true) };
}

describe('whether the lead is at work', () => {
  it('is idle once its turn has ended and nothing has changed for a while', () => {
    const l = lead([user('Alice asked'), turn('end_turn')], { endedAt: NOW });
    // Just ended: the next turn may be about to start.
    expect(l.state()).toBe('busy');
    expect(l.state(NOW + QUIET_MS - 1000)).toBe('busy');
    expect(l.state(NOW + QUIET_MS + 1000)).toBe('idle');
  });

  it('is busy inside a turn, however long the tool it waits on has run', () => {
    const call = turn('tool_use', [{ type: 'tool_use', name: 'Bash', id: 't1' }]);
    expect(lead([user('Alice asked'), call]).state()).toBe('busy');
    expect(lead([user('Alice asked'), call, launched({ stdout: 'ok' })]).state()).toBe('busy');
  });

  it('is busy until each thing it left running in the background reports its end', () => {
    const tasks: Record<string, object> = {
      shell: { stdout: '', stderr: '', backgroundTaskId: 'b1' },
      agent: { isAsync: true, status: 'async_launched', agentId: 'b1' },
      workflow: { status: 'async_launched', taskId: 'b1', runId: 'r1' },
      monitor: { taskId: 'b1', timeoutMs: 600_000, persistent: false },
    };
    for (const [kind, result] of Object.entries(tasks)) {
      const start = [launched(result), turn('end_turn')];
      expect([kind, lead(start).state()]).toEqual([kind, 'busy']);
      // Another task's end, and an event from one still running, end nothing.
      const others = [note('b2', 'completed'), note('b1', null), turn('end_turn')];
      expect([kind, lead([...start, ...others]).state()]).toEqual([kind, 'busy']);
      for (const status of ['completed', 'failed', 'killed']) {
        const ended = [...start, note('b1', status), turn('end_turn')];
        expect([kind, status, lead(ended).state()]).toEqual([kind, status, 'idle']);
      }
    }
    const stop = launched({ message: 'Stopped', task_id: 'b1', task_type: 'local_bash' });
    expect(lead([launched(tasks.shell), stop, turn('end_turn')]).state()).toBe('idle');
  });

  it('does not wait for a persistent monitor, which never ends', () => {
    const monitor = launched({ taskId: 'm1', timeoutMs: 0, persistent: true });
    expect(lead([monitor, turn('end_turn')]).state()).toBe('idle');
  });

  it('does not count what a session before this one left unfinished', () => {
    const cut = [launched({ backgroundTaskId: 'b1' }), turn('tool_use')];
    // POSITIVE CONTROL: the same records in this session are work.
    expect(lead(cut).state()).toBe('busy');
    expect(lead(cut, { endedAt: STARTED - MINUTE }).state()).toBe('idle');
  });

  it('is busy while a subagent writes, and just after a board event arrives', () => {
    const ended = [user('Alice asked'), turn('end_turn')];
    const sub = lead(ended);
    const agent = join(sub.convo, 'session-riverbend', 'subagents', 'agent-a1.jsonl');
    sub.file(agent, '{}\n', NOW - 5000);
    expect(sub.state()).toBe('busy');
    sub.file(agent, '{}\n', NOW - 5 * MINUTE);
    expect(sub.state()).toBe('idle');

    const woken = lead(ended);
    woken.file(join(woken.root, 'board-inbox.md'), 'Bob answered\n', NOW - 5000);
    expect(woken.state()).toBe('busy');
  });

  it('is idle at its first prompt, and follows no link to a transcript', () => {
    const l = lead([]);
    expect(l.state()).toBe('idle');
    const elsewhere = join(scratch, 'elsewhere.jsonl');
    writeFileSync(elsewhere, `${JSON.stringify({ ...turn('tool_use'), ...at(NOW) })}\n`);
    symlinkSync(elsewhere, join(l.convo, 'planted.jsonl'));
    expect(l.state()).toBe('idle');
  });

  it('answers by exit code alone, and tells no session from no answer', () => {
    const l = lead([user('Alice asked'), turn('end_turn')]);
    const bin = mkdtempSync(join(scratch, 'bin-'));
    const run = (tmux: string | null) => {
      rmSync(join(bin, 'tmux'), { force: true });
      if (tmux !== null) {
        writeFileSync(join(bin, 'tmux'), `#!/bin/sh\n${tmux}\n`);
        chmodSync(join(bin, 'tmux'), 0o755);
      }
      const r = spawnSync(process.execPath, [join(machineDir, 'release-lead.ts'), l.root], {
        encoding: 'utf8',
        // No tmux but the stand-in, so a real one on this machine is never asked.
        env: { PATH: bin },
      });
      return [r.status, r.stdout, r.stderr];
    };
    expect(run('[ "$*" = "has-session -t lead" ]')).toEqual([EXIT.idle, '', '']);
    expect(run('exit 1')).toEqual([EXIT.down, '', '']);
    expect(run(null)).toEqual([1, '', '']);
  });
});
