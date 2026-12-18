#!/usr/bin/env bun
/**
 * Whether the lead's session has ended its turn, read from its transcript.
 * `lead.sh supervise` types its wake line only into an idle session: it asks
 * through lead-wake.ts before the line, and here again just before the Enter
 * that submits it.
 *
 *   bun lead-idle.ts <conversation folder> <session start, s>
 *
 * Prints `idle`, `busy` or `unknown`. Idle means the model ended its turn: the
 * newest record of the session's own turns is an `assistant` one whose message
 * has `stop_reason: "end_turn"` and holds no tool call. Claude Code writes one
 * `assistant` record per block of a reply, and each carries the reply's
 * stop reason (`tool_use` while a tool call is pending, `end_turn` at the
 * end; measured on Claude Code 2.1.317 and 2.1.336). A tool's result is a
 * `user` record, so a session whose newest record is one is still working. So
 * is one whose newest record is a channel event, or a prompt that reached a
 * running turn (a `queued_command` attachment).
 *
 * Two other ends of a turn also count as idle: an interrupt or a refused tool,
 * and an API error record. A slash command's own lines and a compact's summary
 * can be written in the middle of a turn, so they change nothing. A session
 * with no turn of its own yet is idle too: a folder with no transcript, or one whose
 * newest turn was written before this session started, because `--continue`
 * does not take up the turn an earlier session was in.
 *
 * A stop reason other than end_turn (max_tokens, refusal, pause_turn) is
 * busy: a wrong busy delays a wake, and a wrong idle could type into a
 * permission prompt. lead.sh says so in lead-health.json when a wake has
 * waited on a busy session past its retype window. `unknown` is a transcript
 * that cannot be read or has no turn records in its tail; lead.sh takes it for
 * idle only after that same window, and only with no menu on the screen.
 */
import { isChannelTurn, newestTranscript, owesReply, stopsTurn, tailLines } from './lead-stuck.ts';

export type TurnState = 'idle' | 'busy' | 'unknown';

/** The parts of a transcript record read here, in lead-wake.ts and in release-lead.ts. */
export interface Rec {
  type?: unknown;
  timestamp?: unknown;
  isSidechain?: unknown;
  isMeta?: unknown;
  isCompactSummary?: unknown;
  isApiErrorMessage?: unknown;
  toolUseResult?: unknown;
  origin?: { kind?: unknown } | null;
  message?: { content?: unknown; stop_reason?: unknown };
  attachment?: { type?: unknown; prompt?: unknown } | null;
  operation?: unknown;
  content?: unknown;
}

/** A transcript line's record, or null when it holds none. */
export function recordOf(line: string): Rec | null {
  try {
    const o = JSON.parse(line);
    return o !== null && typeof o === 'object' ? o : null;
  } catch {
    return null;
  }
}

/** When a record was written, in ms; NaN when it does not say. */
export const atOf = (o: Rec): number =>
  typeof o.timestamp === 'string' ? Date.parse(o.timestamp) : Number.NaN;

/** The state one record leaves the session in, or null for one that is not of its turns. */
export function stateOf(o: Rec): 'idle' | 'busy' | null {
  // A subagent's records are not the session's turns.
  if (o.isSidechain === true) return null;
  if (o.type === 'attachment') return o.attachment?.type === 'queued_command' ? 'busy' : null;
  if (o.type !== 'user' && o.type !== 'assistant') return null;
  // Nor are Claude Code's own notes. A channel event is marked as one, and
  // starts a turn.
  if (o.isMeta === true) return isChannelTurn(o) ? 'busy' : null;
  if (o.type === 'user') return stopsTurn(o) ? 'idle' : owesReply(o) ? 'busy' : null;
  const content = o.message?.content;
  if (Array.isArray(content) && content.some((b) => b?.type === 'tool_use')) return 'busy';
  if (o.isApiErrorMessage === true) return 'idle';
  return o.message?.stop_reason === 'end_turn' ? 'idle' : 'busy';
}

/** How a record ended the turn it is in: with a reply, or without one. Null when it did not. */
export function endOf(o: Rec): 'ended' | 'died' | null {
  if (stateOf(o) === null || o.type === 'attachment') return null;
  if (o.type === 'user') return stopsTurn(o) ? 'died' : null;
  if (o.isApiErrorMessage === true) return 'died';
  if (stateOf(o) === 'idle') return 'ended';
  // A reply cut short (max_tokens, refusal) is no answer. The rest go on.
  const why = o.message?.stop_reason;
  return typeof why === 'string' && !['tool_use', 'pause_turn', 'end_turn'].includes(why)
    ? 'died'
    : null;
}

/** The state a transcript's lines leave a session started at `startMs` in. */
export function stateIn(lines: readonly string[], startMs = 0): TurnState {
  let last: TurnState = 'unknown';
  for (const line of lines) {
    const o = recordOf(line);
    const turn = o && stateOf(o);
    if (o && turn) last = atOf(o) < startMs ? 'idle' : turn;
  }
  return last;
}

export function checkFolder(dir: string, startMs: number): TurnState {
  const file = newestTranscript(dir);
  if (file === null) return 'idle';
  try {
    return stateIn(tailLines(file), startMs);
  } catch {
    return 'unknown';
  }
}

if (import.meta.main) {
  const [dir, start] = process.argv.slice(2);
  if (!dir || !(Number(start) > 0)) {
    console.error('usage: lead-idle.ts <conversation folder> <session start s>');
    process.exit(64);
  }
  console.log(checkFolder(dir, Number(start) * 1000));
}
