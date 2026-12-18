#!/usr/bin/env bun
/**
 * Whether the lead's session has ended its turn, read from its transcript.
 * `lead.sh supervise` asks this before it types the wake line, and again
 * just before the Enter that submits it.
 *
 *   bun lead-idle.ts <conversation folder>
 *
 * Prints `idle` or `busy`. Idle means the model ended its turn: the newest
 * record of the session's own turns is an `assistant` one whose message has
 * `stop_reason: "end_turn"` and holds no tool call. Claude Code writes one
 * `assistant` record per block of a reply, and each carries the reply's
 * stop reason (`tool_use` while a tool call is pending, `end_turn` at the
 * end; measured on Claude Code 2.1.317 and 2.1.336). A tool's result is a
 * `user` record, so a session whose newest record is one is still working.
 *
 * Two other ends of a turn also count as idle: a user record no model call
 * follows (an interrupt, a refused tool, a slash command's own output; the
 * same list lead-stuck.ts uses) and an API error record. A folder with no
 * transcript is idle (a fresh session at its first prompt). Anything else,
 * including an unreadable transcript, one with no turn records in its tail,
 * or a stop reason other than end_turn (max_tokens, refusal, pause_turn), is
 * busy: a wrong busy delays a wake, and a wrong idle could type into a
 * permission prompt. lead.sh says so in lead-health.json when a wake has
 * waited on a busy session past its retype window.
 */
import { newestTranscript, owesReply, tailLines } from './lead-stuck.ts';

export type TurnState = 'idle' | 'busy';

interface Rec {
  type?: unknown;
  isSidechain?: unknown;
  isMeta?: unknown;
  isCompactSummary?: unknown;
  isApiErrorMessage?: unknown;
  toolUseResult?: unknown;
  message?: { content?: unknown; stop_reason?: unknown };
}

/** The state one line leaves the session in, or null for a line that is not one of its turns. */
function stateOf(line: string): TurnState | null {
  let o: Rec;
  try {
    o = JSON.parse(line);
  } catch {
    return null;
  }
  if (o === null || typeof o !== 'object') return null;
  if (o.type !== 'user' && o.type !== 'assistant') return null;
  // A subagent's records and Claude Code's own notes are not the session's turns.
  if (o.isSidechain === true || o.isMeta === true) return null;
  if (o.type === 'user') return owesReply(o) ? 'busy' : 'idle';
  const content = o.message?.content;
  if (Array.isArray(content) && content.some((b) => b?.type === 'tool_use')) return 'busy';
  if (o.isApiErrorMessage === true) return 'idle';
  return o.message?.stop_reason === 'end_turn' ? 'idle' : 'busy';
}

/** The state the newest of a transcript's lines leaves the session in, or null when none is a turn. */
export function lastTurn(lines: readonly string[]): TurnState | null {
  let last: TurnState | null = null;
  for (const line of lines) last = stateOf(line) ?? last;
  return last;
}

/** The same, with no turn read as busy. */
export const turnState = (lines: readonly string[]): TurnState => lastTurn(lines) ?? 'busy';

export function checkFolder(dir: string): TurnState {
  const file = newestTranscript(dir);
  if (file === null) return 'idle';
  try {
    return turnState(tailLines(file));
  } catch {
    return 'busy';
  }
}

if (import.meta.main) {
  const [dir] = process.argv.slice(2);
  if (!dir) {
    console.error('usage: lead-idle.ts <conversation folder>');
    process.exit(64);
  }
  console.log(checkFolder(dir));
}
