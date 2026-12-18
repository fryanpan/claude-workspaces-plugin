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
 * What it cannot see: a tool or MCP call that never returns, and a reply
 * that stalls after its first block was written, both read as answered,
 * because the newest record is the model's own. API failures end in an
 * assistant error record, so they are not stuck either.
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

/** The tail of the newest transcript that is read: past the largest tool result Claude Code keeps inline. */
const TAIL_BYTES = 8 * 1024 * 1024;

interface Rec {
  type: 'user' | 'assistant';
  at: number;
}

/** Text a user record carries: its string content, or its text and tool_result blocks'. */
function textsOf(content: unknown): string[] {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((b: { type?: unknown; text?: unknown; content?: unknown }) => {
    if (b?.type === 'text' && typeof b.text === 'string') return [b.text];
    if (b?.type === 'tool_result') return textsOf(b.content);
    return [];
  });
}

/** Words that open a user record that stops a turn: an interrupt (Esc), or a person refusing a tool. */
const STOPS = ['[Request interrupted', "The user doesn't want to proceed", 'User rejected'];
/** A slash command's own lines (/context, /mcp), typed by someone attached through tmux. */
const COMMANDS = [
  '<command-name>',
  '<command-message>',
  '<local-command-stdout>',
  '<local-command-stderr>',
];

interface UserRec {
  isCompactSummary?: unknown;
  toolUseResult?: unknown;
  message?: { content?: unknown };
}

function opensWith(o: UserRec, words: readonly string[]): boolean {
  const result = o.toolUseResult;
  if (typeof result === 'string' && words.some((w) => result.startsWith(w))) return true;
  return textsOf(o.message?.content).some((t) => words.some((w) => t.trimStart().startsWith(w)));
}

/** Whether a user record stopped the turn it is in. */
export const stopsTurn = (o: UserRec): boolean => opensWith(o, STOPS);

/** Whether a user record is one the model owes a reply to. */
export const owesReply = (o: UserRec): boolean =>
  o.isCompactSummary !== true && !stopsTurn(o) && !opensWith(o, COMMANDS);

/** Whether a record is a channel event that started a turn, which Claude Code marks `isMeta`. */
export const isChannelTurn = (o: {
  type?: unknown;
  origin?: { kind?: unknown } | null;
}): boolean => o.type === 'user' && o.origin?.kind === 'channel';

function recOf(line: string): Rec | null {
  let o: {
    type?: unknown;
    timestamp?: unknown;
    isSidechain?: unknown;
    isMeta?: unknown;
    isCompactSummary?: unknown;
    toolUseResult?: unknown;
    origin?: { kind?: unknown } | null;
    message?: { content?: unknown };
  };
  try {
    o = JSON.parse(line);
  } catch {
    return null;
  }
  if (o === null || typeof o !== 'object') return null;
  if (o.type !== 'user' && o.type !== 'assistant') return null;
  // A subagent's records and Claude Code's own notes are not the session's
  // turns. A channel event carries the notes' mark and is one.
  if (o.isSidechain === true || (o.isMeta === true && !isChannelTurn(o))) return null;
  const at = typeof o.timestamp === 'string' ? Date.parse(o.timestamp) : Number.NaN;
  if (!Number.isFinite(at)) return null;
  // A record no reply follows ends the turn as a reply would.
  if (o.type === 'user' && !owesReply(o)) return { type: 'assistant', at };
  return { type: o.type, at };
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

/** The last `bytes` of a file as lines, the first (likely partial) one dropped when cut. */
export function tailLines(path: string, bytes = TAIL_BYTES): string[] {
  const fd = openSync(path, 'r');
  try {
    const size = lstatSync(path).size;
    const from = Math.max(0, size - bytes);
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
