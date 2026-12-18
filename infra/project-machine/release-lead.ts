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
 *   - the session has not ended its turn (`lead-idle.ts`). A compaction's
 *     summary is not the end of one: Claude Code compacts inside a turn too;
 *   - a subagent, workflow or shell it left running in the background has
 *     not reported its end. Claude Code writes the launch, or a finished
 *     subagent's resume, into the transcript (`toolUseResult`) and the end as
 *     a `<task-notification>` with a status;
 *   - a subagent's own transcript ends in a tool call with no result. This is
 *     how a teammate, which reports no end, is seen at work. One that has not
 *     changed for an hour is not counted, because a teammate that was killed
 *     leaves the same thing behind;
 *   - the transcript or the board inbox changed in the last QUIET_MS, or a
 *     subagent's transcript in the last SUBAGENT_QUIET_MS. A lead between two
 *     turns is not idle, and an event that has just arrived is about to start
 *     one.
 *
 * Only what was written since this session started counts as unfinished: a
 * resumed session does not go on with a turn a restart cut off, and the
 * background tasks of the session before ended with it.
 *
 * A persistent monitor is not work: it runs for as long as the session does.
 * A task started more than 8 MB of transcript ago is not seen.
 */
import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { type Rec as TurnRec, recordOf, stateOf } from './lead-idle.ts';
import { newestTranscript, tailLines } from './lead-stuck.ts';

export type LeadState = 'idle' | 'busy' | 'down';
export const EXIT: Record<LeadState, number> = { idle: 20, busy: 21, down: 22 };
export const QUIET_MS = 30_000;
export const SUBAGENT_QUIET_MS = 120_000;
const SUBAGENT_STALE_MS = 3_600_000;
const SUBAGENT_TAIL_BYTES = 1024 * 1024;

type Rec = TurnRec & { timestamp?: unknown };

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

/**
 * One pass over a transcript's lines written at or after `startMs`: the state
 * its newest turn record leaves the session in, and each background task it
 * names, true while running. In file order, because a subagent that ended can
 * be resumed.
 */
function readSession(lines: readonly string[], startMs: number) {
  const tasks = new Map<string, boolean>();
  let turn: 'idle' | 'busy' | null = null;
  for (const line of lines) {
    const o: Rec | null = recordOf(line);
    if (!o || typeof o.timestamp !== 'string' || !(Date.parse(o.timestamp) >= startMs)) continue;
    if (o.isCompactSummary !== true) turn = stateOf(o) ?? turn;
    if (o.type === 'user' && o.toolUseResult !== null && typeof o.toolUseResult === 'object') {
      const r = o.toolUseResult as Record<string, unknown>;
      const id =
        str(r.backgroundTaskId) ??
        str(r.resumedAgentId) ??
        (r.status === 'async_launched' ? (str(r.agentId) ?? str(r.taskId)) : null) ??
        (r.persistent === false ? str(r.taskId) : null);
      if (id) tasks.set(id, true);
      // TaskStop's own result.
      const stopped = str(r.task_id);
      if (stopped && typeof r.message === 'string') tasks.set(stopped, false);
    }
    if (!line.includes('<task-id>')) continue;
    for (const note of line.split('</task-notification>')) {
      // A monitor's event carries no status: the monitor is still running.
      const status = /<status>(\w+)/.exec(note)?.[1];
      if (!status || status === 'running') continue;
      for (const m of note.matchAll(/<task-id>([\w-]+)<\/task-id>/g)) tasks.set(m[1] ?? '', false);
    }
  }
  return { turn, tasks };
}

/** Whether the newest record of a subagent's transcript is a tool call still waiting for its result. */
function inToolCall(path: string): boolean {
  let pending = false;
  for (const line of tailLines(path, SUBAGENT_TAIL_BYTES)) {
    const o = recordOf(line);
    if (o?.type !== 'user' && o?.type !== 'assistant') continue;
    const content = o.message?.content;
    pending = Array.isArray(content) && content.some((b) => b?.type === 'tool_use');
  }
  return pending;
}

/** When a path last changed, or 0 when it is not there. Links are not followed. */
const changedAt = (path: string): number =>
  lstatSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0;

/** The subagent transcripts of the session `transcript` belongs to. Links are not followed. */
function subagents(transcript: string): { path: string; id: string; changed: number }[] {
  const dir = join(transcript.replace(/\.jsonl$/, ''), 'subagents');
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const path = join(dir, name);
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (!name.endsWith('.jsonl') || !st?.isFile()) return [];
    const id = basename(name, '.jsonl').replace(/^agent-/, '');
    return [{ path, id, changed: st.mtimeMs }];
  });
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
  const quiet = (changed: number, ms: number) => nowMs - changed >= ms;
  const watched = [
    join(root, 'board-inbox.md'),
    join(root, 'board-queue'),
    join(root, 'board-events'),
    ...(file ? [file] : []),
  ];
  if (!watched.every((p) => quiet(changedAt(p), QUIET_MS))) return 'busy';
  // A fresh session at its first prompt has no transcript.
  if (!file) return 'idle';
  const agents = subagents(file);
  if (!agents.every((a) => quiet(a.changed, SUBAGENT_QUIET_MS))) return 'busy';
  const start = sessionStart(root);
  const { turn, tasks } = readSession(tailLines(file), start);
  if (turn === 'busy' || [...tasks.values()].includes(true)) return 'busy';
  const atWork = agents.some(
    (a) =>
      a.changed >= start &&
      !quiet(a.changed, SUBAGENT_STALE_MS) &&
      tasks.get(a.id) !== false &&
      inToolCall(a.path),
  );
  return atWork ? 'busy' : 'idle';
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
