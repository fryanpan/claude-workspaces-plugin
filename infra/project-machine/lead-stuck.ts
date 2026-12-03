#!/usr/bin/env bun
/**
 * Whether the lead's session is stuck: it was handed something to answer and
 * has written no answer for `stuck after` seconds. `lead.sh supervise` runs
 * this every 30 seconds as the `lead` user and ends a stuck session.
 *
 *   bun lead-stuck.ts <conversation folder> <session start, s> <now, s> <stuck after, s>
 *
 * The signal is the one the lead already writes: its transcript. Claude Code
 * appends a `user` record when a prompt, a channel event or a tool's result
 * reaches the model, and an `assistant` record for each block of the model's
 * reply. So the session owes a reply exactly while its newest record is a
 * `user` one. Silence alone is never stuck: a lead whose newest record is its
 * own reply is idle, however long ago that was, and one whose newest record is
 * a tool call is waiting on the tool or on a person to allow it, which a
 * restart would only lose.
 *
 * Only records written since this session started count. A record from
 * before it is one the resumed session (`--continue`) will not answer by
 * itself, so counting it would end every session that followed a stuck one.
 *
 * Prints one word: `stuck`, `answered` (the session has replied since it
 * started, which resets the supervisor's count of stuck ends in a row),
 * `waiting` (a reply is owed, inside the window), or `quiet` (nothing since
 * the start). An unreadable folder is `quiet`: a failed check never ends a
 * session.
 */
import { closeSync, lstatSync, openSync, readSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export type Verdict = 'stuck' | 'answered' | 'waiting' | 'quiet';

/** The tail of the newest transcript that is read. A turn's records are far smaller. */
const TAIL_BYTES = 1024 * 1024;

interface Rec {
  type: 'user' | 'assistant';
  at: number;
}

function recOf(line: string): Rec | null {
  let o: { type?: unknown; timestamp?: unknown; isSidechain?: unknown; isMeta?: unknown };
  try {
    o = JSON.parse(line);
  } catch {
    return null;
  }
  if (o === null || typeof o !== 'object') return null;
  if (o.type !== 'user' && o.type !== 'assistant') return null;
  // A subagent's records and Claude Code's own notes are not the session's turns.
  if (o.isSidechain === true || o.isMeta === true) return null;
  const at = typeof o.timestamp === 'string' ? Date.parse(o.timestamp) : Number.NaN;
  return Number.isFinite(at) ? { type: o.type, at } : null;
}

/** The verdict on a transcript's lines, all times in ms since the epoch. */
export function judge(
  lines: readonly string[],
  startMs: number,
  nowMs: number,
  stuckAfterMs: number,
): Verdict {
  let last: Rec | null = null;
  for (const line of lines) {
    const r = recOf(line);
    // In file order: Claude Code appends, so the last line is the newest.
    if (r && r.at >= startMs) last = r;
  }
  if (last === null) return 'quiet';
  if (last.type === 'assistant') return 'answered';
  return nowMs - last.at >= stuckAfterMs ? 'stuck' : 'waiting';
}

/** The newest main transcript in the folder; subagents' live in subfolders. Links are not followed. */
export function newestTranscript(dir: string): string | null {
  let best: { path: string; mtime: number } | null = null;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return null;
  }
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue;
    const path = join(dir, name);
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (!st?.isFile()) continue;
    if (best === null || st.mtimeMs > best.mtime) best = { path, mtime: st.mtimeMs };
  }
  return best?.path ?? null;
}

/** The last `TAIL_BYTES` of a file as lines, the first (likely partial) one dropped when cut. */
export function tailLines(path: string): string[] {
  const fd = openSync(path, 'r');
  try {
    const size = lstatSync(path).size;
    const from = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - from);
    readSync(fd, buf, 0, buf.length, from);
    const lines = buf.toString('utf8').split('\n');
    return from > 0 ? lines.slice(1) : lines;
  } finally {
    closeSync(fd);
  }
}

export function checkFolder(
  dir: string,
  startS: number,
  nowS: number,
  stuckAfterS: number,
): Verdict {
  const file = newestTranscript(dir);
  if (file === null) return 'quiet';
  try {
    return judge(tailLines(file), startS * 1000, nowS * 1000, stuckAfterS * 1000);
  } catch {
    return 'quiet';
  }
}

if (import.meta.main) {
  const [dir, ...nums] = process.argv.slice(2);
  const [start, now, after] = nums.map(Number);
  if (!dir || ![start, now, after].every((n) => Number.isFinite(n) && (n as number) > 0)) {
    console.error('usage: lead-stuck.ts <conversation folder> <start s> <now s> <stuck after s>');
    process.exit(64);
  }
  console.log(checkFolder(dir, start as number, now as number, after as number));
}
