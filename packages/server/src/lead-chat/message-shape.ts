/**
 * The shapes of a lead chat row: who a mirrored row is by, what a page is
 * handed of one, and how a message's files read to the lead.
 */
import type { LeadChatAttachment, LeadChatMessage } from '@claude-workspaces/core/lead-chat';
import { ADDRESSED_HISTORY, ADDRESSED_HISTORY_MS } from '../spoken-reply/addressed.ts';
import { CONVERSATION_KEEP, type ConversationTurn } from '../spoken-reply/agent-conversation.ts';
import type { StoredLeadChatMessage } from './log.ts';

export type StoredMessage = StoredLeadChatMessage;

/** Who a mirrored terminal prompt and a mirrored board event are by. */
export const TERMINAL_AUTHOR_ID = 'lead-terminal';
export const CHANNEL_AUTHOR_ID = 'lead-channel';

/** What the lead reads about a message's files: one line each, with the id
 *  `read_chat_attachment` takes. */
export function attachmentLines(workspaceId: string, files: readonly LeadChatAttachment[]): string {
  if (files.length === 0) return '';
  const lines = files.map(
    (f) =>
      `[Attached: ${JSON.stringify(f.name)} (${f.image ? f.type : 'file'}, ${f.size} bytes). ` +
      `Read it with read_chat_attachment(workspaceId="${workspaceId}", fileId="${f.id}").]`,
  );
  return `\n${lines.join('\n')}`;
}

/** The Stop note's closing row for these words (one may be cut shorter). */
export function closingRowOf(
  list: readonly StoredMessage[],
  text: string,
): StoredMessage | undefined {
  const words = text.trim();
  if (!words) return undefined;
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (!m) continue;
    if (m.role === 'person' && m.via !== 'channel') return undefined;
    if (m.role !== 'agent' || !m.turnEnd || m.via === 'terminal') continue;
    const said = m.text.trim();
    if (said === words || said.startsWith(words) || words.startsWith(said)) return m;
    return undefined;
  }
  return undefined;
}

export function withoutStreaming(m: StoredMessage): StoredMessage {
  const { streaming: _streaming, ...rest } = m;
  return rest;
}

/** A row the lead's own session put here, which the lead is never handed
 *  back as conversation. */
export function isMirrored(m: LeadChatMessage): boolean {
  return m.via === 'terminal' || m.via === 'channel' || m.turnEnd === true;
}

/** The longest turn the lead is handed as history, in characters. */
const HISTORY_TURN_MAX = 1000;

/** The turns before the next message, as the lead is handed them. Neither its
 *  own session's rows nor words judged said to someone else in the room: those
 *  were never said to the lead. */
export function handedHistory(list: readonly StoredMessage[]): ConversationTurn[] {
  return list
    .filter((m) => !isMirrored(m) && m.state !== 'not-for-agent')
    .slice(-CONVERSATION_KEEP)
    .map((m) => ({
      from: m.role === 'agent' ? 'agent' : 'owner',
      text: m.text.slice(0, HISTORY_TURN_MAX),
    }));
}

/** What the addressing judge reads before a heard turn to the lead
 *  (`addressed.ts`): the chat's last few turns from every page, typed or
 *  spoken, and the lead's own words, which it is never handed back but which
 *  hold the question a short reply answers. Never a board event (anyone on
 *  the board may have written it), a tool call, the lead's mid-turn
 *  narration (it would push a typed question out), a message still being
 *  written, words judged said to someone else, or a turn older than
 *  `ADDRESSED_HISTORY_MS` at `now`. */
export function judgedHistory(list: readonly StoredMessage[], now: number): ConversationTurn[] {
  return list
    .filter(
      (m) =>
        m.ts >= now - ADDRESSED_HISTORY_MS &&
        m.via !== 'channel' &&
        !m.tool &&
        !m.streaming &&
        !(m.role === 'agent' && m.via === 'terminal' && !m.turnEnd) &&
        m.state !== 'not-for-agent' &&
        m.text.trim() !== '',
    )
    .slice(-ADDRESSED_HISTORY)
    .map((m) => ({ from: m.role === 'agent' ? 'agent' : 'owner', text: m.text }));
}

/** What a page is handed: never the queue id, which only the lead answers by. */
export function publicMessage(m: StoredMessage): LeadChatMessage {
  const { queueId: _queueId, sentTo: _sentTo, ...rest } = m;
  return rest;
}
