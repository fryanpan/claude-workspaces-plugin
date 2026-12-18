#!/usr/bin/env bun
/**
 * Whether the lead is at work, for the machine's release check
 * (`release-wait.sh`): a release waits while it is. Run as the `lead` user,
 * because only that user can read the lead's folder.
 *
 *   bun release-lead.ts <lead root>
 *
 * The answer is the exit code alone: 20 idle, 21 busy, 22 no session is
 * running. Anything else means it could not tell. Nothing is printed, because
 * the caller is root and reads no text from a process the lead could alter.
 *
 * Busy is any of these:
 *
 *   - the session has not ended its turn (`lead-idle.ts`);
 *   - a subagent, workflow or shell it left running in the background has
 *     not reported its end. Claude Code writes the launch into the
 *     transcript (`toolUseResult`) and the end as a `<task-notification>`
 *     with a status;
 *   - a transcript, a subagent's transcript or the board inbox changed in the
 *     last QUIET_MS. A lead between two turns is not idle, and an event that
 *     has just arrived is about to start one.
 *
 * Only records written since this session started count for the first two:
 * a resumed session does not go on with a turn a restart cut off, and the
 * background tasks of the session before ended with it.
 *
 * A persistent monitor is not work: it runs for as long as the session does.
 */
import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { lastTurn } from './lead-idle.ts';
import { newestTranscript, tailLines } from './lead-stuck.ts';

export type LeadState = 'idle' | 'busy' | 'down';
export const EXIT: Record<LeadState, number> = { idle: 20, busy: 21, down: 22 };
export const QUIET_MS = 30_000;

interface Rec {
  type?: unknown;
  timestamp?: unknown;
  toolUseResult?: unknown;
}

const parse = (line: string): Rec | null => {
  try {
    const o = JSON.parse(line);
    return o !== null && typeof o === 'object' ? o : null;
  } catch {
    return null;
  }
};

/** The lines written at or after `startMs`. One with no time on it is dropped. */
export function linesSince(lines: readonly string[], startMs: number): string[] {
  return lines.filter((l) => {
    const t = parse(l)?.timestamp;
    return typeof t === 'string' && Date.parse(t) >= startMs;
  });
}

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

/** The background tasks these lines start and never report the end of. */
export function runningTasks(lines: readonly string[]): string[] {
  const running = new Set<string>();
  const ended = new Set<string>();
  for (const line of lines) {
    const o = parse(line);
    if (o?.type === 'user' && o.toolUseResult !== null && typeof o.toolUseResult === 'object') {
      const r = o.toolUseResult as Record<string, unknown>;
      const id =
        str(r.backgroundTaskId) ??
        (r.status === 'async_launched' ? (str(r.agentId) ?? str(r.taskId)) : null) ??
        (r.persistent === false ? str(r.taskId) : null);
      if (id) running.add(id);
      // TaskStop's own result.
      const stopped = str(r.task_id);
      if (stopped && typeof r.message === 'string') ended.add(stopped);
    }
    if (!line.includes('<task-id>')) continue;
    for (const note of line.split('</task-notification>')) {
      // A monitor's event carries no status: the monitor is still running.
      const status = /<status>(\w+)/.exec(note)?.[1];
      if (!status || status === 'running') continue;
      for (const m of note.matchAll(/<task-id>([\w-]+)<\/task-id>/g)) ended.add(m[1] as string);
    }
  }
  return [...running].filter((id) => !ended.has(id));
}

/** When a path last changed, or 0 when it is not there. Links are not followed. */
const changedAt = (path: string): number =>
  lstatSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0;

/** The subagent transcripts of the session `transcript` belongs to. */
function subagents(transcript: string): string[] {
  const dir = join(transcript.replace(/\.jsonl$/, ''), 'subagents');
  try {
    return readdirSync(dir).map((n) => join(dir, n));
  } catch {
    return [];
  }
}

/** When the supervisor started this session (lead.sh), in ms; 0 when it does not say. */
function sessionStart(root: string): number {
  try {
    const text = readFileSync(join(root, 'session-started'), 'utf8').trim();
    return /^\d{1,12}$/.test(text) ? Number(text) * 1000 : 0;
  } catch {
    return 0;
  }
}

/** Throws when the transcript cannot be read. */
export function leadState(root: string, nowMs: number, running: () => boolean): LeadState {
  if (!running()) return 'down';
  // The folder lead.sh's convo_dir names.
  const convo = join(root, 'claude-projects', join(root, 'work').replace(/[^a-zA-Z0-9]/g, '-'));
  const file = newestTranscript(convo);
  const watched = [
    join(root, 'board-inbox.md'),
    join(root, 'board-events'),
    ...(file ? [file, ...subagents(file)] : []),
  ];
  if (watched.some((p) => nowMs - changedAt(p) < QUIET_MS)) return 'busy';
  // A fresh session at its first prompt has no transcript.
  if (!file) return 'idle';
  const lines = linesSince(tailLines(file), sessionStart(root));
  if (lastTurn(lines) === 'busy') return 'busy';
  return runningTasks(lines).length > 0 ? 'busy' : 'idle';
}

/** Whether the supervisor's tmux session is there. Throws when tmux does not answer. */
function sessionRunning(): boolean {
  const r = spawnSync('tmux', ['has-session', '-t', 'lead'], { stdio: 'ignore', timeout: 5000 });
  if (r.error || r.status === null) throw r.error ?? new Error('tmux did not answer');
  return r.status === 0;
}

if (import.meta.main) {
  const [root] = process.argv.slice(2);
  let code = 64;
  if (root) {
    try {
      code = EXIT[leadState(root, Date.now(), sessionRunning)];
    } catch {
      code = 1;
    }
  }
  process.exit(code);
}
