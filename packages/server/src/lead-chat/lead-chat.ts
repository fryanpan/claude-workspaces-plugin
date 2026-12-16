/**
 * The lead chat: what a person types to a board's lead, and what the lead
 * answers, kept per board and shown live on every page of it.
 *
 * A message travels exactly as a turn addressed to one agent on the converse
 * socket does (`spoken-reply/agent-conversation.ts`): a row on the lead's
 * ADDRESSED comment queue, so a lead with no stream reads it at its next
 * attach, then one `voice.request` frame on the lead's own streams. No other
 * agent sees it. The lead answers with `answer_voice`, whose route asks this
 * module first (`answer`), so an answer that comes back an hour later still
 * lands: which question is waiting is in the log, not in a socket.
 *
 * Turns a person SAYS to the lead on a converse socket are written here too
 * (`voiceTurn`, `voiceReply`), so the chat is one conversation whether the
 * person typed or talked.
 *
 * A page is handed the latest `LEAD_CHAT_PAGE` messages and pages back from
 * there (`page`) until the first: the latest `LEAD_CHAT_KEEP` out of memory,
 * anything older off the log.
 *
 * The lead's own Claude Code session is mirrored in (`mirror*`, and
 * `mirror.ts` for mid-turn text and tool calls) by the plugin's hooks. A
 * message to the lead goes `sent` → `received` (its MCP child acked the row)
 * → `done` when the turn that took it ends, or `answered`. Nothing mirrored
 * is sent to the lead again or spoken: speech is `answer_voice`'s alone.
 *
 * Every change goes to the board's pages as a `lead-chat.changed` frame and
 * to no agent stream: the lead already has its own frame, and a page frame on
 * an agent's stream would cost that session a turn.
 */
import { agentIdForName } from '@claude-workspaces/core/identity';
import {
  LEAD_CHAT_EVENT,
  LEAD_CHAT_PAGE,
  type LeadChatAttachment,
  type LeadChatCursor,
  type LeadChatFrame,
  type LeadChatHistoryPage,
  type LeadChatLead,
  type LeadChatMessage,
  type LeadChatSnapshot,
  compareLeadChatEntries,
} from '@claude-workspaces/core/lead-chat';
import type { HeardBy, VoiceTurnState } from '../spoken-reply/agent-conversation.ts';
import {
  type AgentLine,
  type AgentVoiceFrame,
  sentAck,
} from '../spoken-reply/agent-conversation.ts';
import type { VoiceContext } from '../voice-prompt.ts';
import { HeardTurns } from './heard-turns.ts';
import { LEAD_CHAT_KEEP, type LeadChatLog } from './log.ts';
import {
  CHANNEL_AUTHOR_ID,
  type StoredMessage,
  TERMINAL_AUTHOR_ID,
  attachmentLines,
  closingRowOf,
  handedHistory,
  judgedHistory,
  publicMessage,
  withoutStreaming,
} from './message-shape.ts';

export interface LeadChatDeps {
  log: LeadChatLog;
  line: AgentLine;
  /** The board's lead, by id and display name; null when the seat is empty. */
  leadOf(workspaceId: string): LeadChatLead | null;
  /** Send a frame to the board's pages only. */
  broadcast(workspaceId: string, frame: LeadChatFrame): void;
  /** Told when the lead's session starts and ends a turn. */
  turn?(workspaceId: string, phase: 'start' | 'end'): void;
  newId(): string;
  now?: () => number;
}

/** A prompt the lead's session took, as its UserPromptSubmit hook posts it
 *  (`routes/prompt-marks.ts`). */
export interface MirroredPrompt {
  typed: boolean;
  /** A typed prompt's text, reduced by the hook. */
  text?: string;
  /** A board event the session took as a prompt: who caused it, one reduced
   *  line of it, and the queue row it delivered, when it was one. */
  channel?: { author?: string; text: string; queueId?: string };
}

export { CHANNEL_AUTHOR_ID, TERMINAL_AUTHOR_ID };

export type LeadChatPost =
  | { ok: true; message: LeadChatMessage }
  | { ok: false; error: 'write-failed' };

interface Waiting {
  workspaceId: string;
  messageId: string;
  agentId: string;
}

export class LeadChat {
  private readonly boards = new Map<string, LeadChatMessage[]>();
  /** Boards whose held list is their whole conversation (no log read). */
  private readonly complete = new Set<string>();
  /** queueId → the person's message it answers. Rebuilt from the log. */
  private readonly waiting = new Map<string, Waiting>();
  /** queueId → the message a spoken turn wrote, for its answer. */
  private readonly spoken = new Map<string, Waiting>();
  private readonly heardTurns = new HeardTurns();
  /** How many turns the lead's session has begun (mirrored prompts), per
   *  board. A count, not a clock: an ack can land in the millisecond its
   *  turn's prompt did, and must still order after it. */
  private readonly turns = new Map<string, number>();
  /** messageId → the turn that took it: the one whose prompt delivered it,
   *  or for an ack, the one after the turn running when it landed. */
  private readonly takenBy = new Map<string, number>();
  private readonly now: () => number;

  constructor(private readonly deps: LeadChatDeps) {
    this.now = deps.now ?? Date.now;
  }

  snapshot(workspaceId: string): LeadChatSnapshot {
    const list = this.messages(workspaceId);
    return {
      lead: this.deps.leadOf(workspaceId),
      messages: list.slice(-LEAD_CHAT_PAGE).map(publicMessage),
      more: list.length > LEAD_CHAT_PAGE || !this.complete.has(workspaceId),
    };
  }

  /**
   * The `limit` messages just before `before`, oldest first. Served from
   * memory while it reaches far enough back, else from the log; null when
   * the log could not be read.
   */
  async page(
    workspaceId: string,
    before: LeadChatCursor,
    limit: number,
  ): Promise<LeadChatHistoryPage | null> {
    const earlier = (list: readonly StoredMessage[]) =>
      list.filter((m) => compareLeadChatEntries(m, before) < 0);
    let older = earlier(this.messages(workspaceId));
    if (older.length <= limit && !this.complete.has(workspaceId)) {
      const all = await this.deps.log.history(workspaceId);
      if (!all) return null;
      older = earlier(all);
    }
    return { messages: older.slice(-limit).map(publicMessage), more: older.length > limit };
  }

  /** A person's message, typed or dictated on the page: recorded, then sent. */
  post(
    workspaceId: string,
    author: { id: string; name: string },
    text: string,
    context?: VoiceContext,
    via: 'chat' | 'voice' = 'chat',
    attachments: readonly LeadChatAttachment[] = [],
  ): LeadChatPost {
    const lead = this.deps.leadOf(workspaceId);
    const history = handedHistory(this.messages(workspaceId));
    const message: StoredMessage = {
      id: this.deps.newId(),
      role: 'person',
      author: { id: author.id, name: author.name },
      text,
      ts: this.now(),
      via,
      state: 'no-lead',
      ...(attachments.length > 0 ? { attachments: [...attachments] } : {}),
    };
    if (lead) {
      const queueId = this.deps.newId();
      const frame: AgentVoiceFrame & { leadChat: true } = {
        event: 'voice.request',
        workspaceId,
        route: 'agent',
        to: lead.agentId,
        transcript: `${text}${attachmentLines(workspaceId, attachments)}`.trim(),
        ack: sentAck(lead.name),
        queueId,
        conversationId: `lead-chat-${workspaceId}`,
        conversation: history,
        actor: { id: author.id, name: author.name },
        ts: message.ts,
        leadChat: true,
        via,
        ...(context ? { context } : {}),
      };
      const sent = this.deps.line.deliver(frame);
      if (sent !== null) {
        message.state = sent > 0 ? 'sent' : 'queued';
        message.queueId = queueId;
        message.sentTo = lead.agentId;
        this.waiting.set(queueId, { workspaceId, messageId: message.id, agentId: lead.agentId });
      }
    }
    if (!this.record(workspaceId, message)) return { ok: false, error: 'write-failed' };
    return { ok: true, message: publicMessage(message) };
  }

  /** The lead's `answer_voice` for `queueId`, shown as `written` if given,
   *  else `text`. True when it answered a chat message from this board's lead. */
  answer(
    workspaceId: string,
    queueId: string,
    text: string,
    by: string,
    written?: string,
  ): boolean {
    this.messages(workspaceId);
    const w = this.waiting.get(queueId);
    if (!w || w.workspaceId !== workspaceId || w.agentId !== by) return false;
    this.waiting.delete(queueId);
    this.reply(w, written?.trim() || text);
    return true;
  }

  /** A turn said to `agentId` on a converse socket. Written only when that
   *  agent is the board's lead: a talk with any other agent is not this chat. */
  voiceTurn(
    workspaceId: string,
    agentId: string,
    actor: { id: string; name: string },
    transcript: string,
    queueId: string,
    state: VoiceTurnState,
    heard?: HeardBy,
  ): void {
    if (this.deps.leadOf(workspaceId)?.agentId !== agentId) return;
    // Another page of the speaker's heard the same sentence (`heard-turns.ts`).
    const person = `${workspaceId}\0${actor.id}`;
    const sent = state !== 'not-for-agent';
    const same = heard ? this.heardTurns.same(person, heard) : undefined;
    if (same && !sent) return;
    const prev =
      same && !same.sent
        ? this.messages(workspaceId).find((x) => x.id === same.messageId)
        : undefined;
    const message: LeadChatMessage = prev
      ? { ...prev, text: transcript, state }
      : {
          id: this.deps.newId(),
          role: 'person',
          author: { id: actor.id, name: actor.name },
          text: transcript,
          ts: this.now(),
          via: 'voice',
          state,
        };
    if (!this.record(workspaceId, message)) return;
    if (heard) this.heardTurns.keep(person, message.id, heard, sent);
    // A turn nobody was sent waits for no answer.
    if (sent) this.spoken.set(queueId, { workspaceId, messageId: message.id, agentId });
  }

  /** The judge's history for a turn heard for `agentId`, when it is the lead. */
  heardHistory(workspaceId: string, agentId: string) {
    if (this.deps.leadOf(workspaceId)?.agentId !== agentId) return undefined;
    return judgedHistory(this.messages(workspaceId), this.now());
  }

  /** A spoken turn's answer, kept whether or not a socket waits; `written`: nobody heard it. */
  voiceReply(workspaceId: string, queueId: string, text: string, by?: string, written?: boolean) {
    const w = this.spoken.get(queueId);
    if (!w || w.workspaceId !== workspaceId || (by !== undefined && w.agentId !== by)) return;
    this.spoken.delete(queueId);
    this.reply(w, text, written);
  }

  /** The board's lead is the session `agentName` names: by the id an agent
   *  of that name attaches under, or by the name it attached with. */
  isLead(workspaceId: string, agentName: string): boolean {
    const lead = this.deps.leadOf(workspaceId);
    if (!lead) return false;
    return agentIdForName(agentName) === lead.agentId || agentName === lead.name;
  }

  /**
   * The lead's MCP child acked queue row `queueId`: the lead's session has
   * the message it carried. A typed or spoken message on this board moves to
   * `received`; anything else is not this chat's.
   */
  received(workspaceId: string, queueId: string): boolean {
    return this.take(workspaceId, queueId, this.now(), (this.turns.get(workspaceId) ?? 0) + 1);
  }

  private take(workspaceId: string, queueId: string, at: number, turn: number): boolean {
    this.messages(workspaceId);
    const w = this.waiting.get(queueId) ?? this.spoken.get(queueId);
    if (!w || w.workspaceId !== workspaceId) return false;
    const m = this.messages(workspaceId).find((x) => x.id === w.messageId);
    if (!m || (m.state !== 'sent' && m.state !== 'queued')) return false;
    if (!this.record(workspaceId, { ...m, state: 'received', receivedAt: at })) return false;
    this.takenBy.set(m.id, turn);
    return true;
  }

  /**
   * A prompt the lead's session took, mirrored into the chat. A prompt
   * typed in its terminal shows as a person's message; a board event shows
   * as a channel row — unless it is the delivery of a message already in the
   * chat, which only moves that message to `received`. False when `agentName`
   * is not the lead or there is nothing to show.
   */
  mirrorPrompt(workspaceId: string, agentName: string, p: MirroredPrompt): boolean {
    if (!this.isLead(workspaceId, agentName)) return false;
    const started = this.now();
    const turn = (this.turns.get(workspaceId) ?? 0) + 1;
    this.turns.set(workspaceId, turn);
    this.deps.turn?.(workspaceId, 'start');
    if (p.typed) {
      if (!p.text) return false;
      return this.record(workspaceId, {
        id: this.deps.newId(),
        role: 'person',
        author: { id: TERMINAL_AUTHOR_ID, name: 'Terminal' },
        text: p.text,
        ts: this.now(),
        via: 'terminal',
      });
    }
    const c = p.channel;
    if (!c?.text) return false;
    if (c.queueId) {
      this.messages(workspaceId);
      if (this.waiting.has(c.queueId) || this.spoken.has(c.queueId)) {
        this.take(workspaceId, c.queueId, started, turn);
        return true;
      }
    }
    return this.record(workspaceId, {
      id: this.deps.newId(),
      role: 'person',
      author: { id: CHANNEL_AUTHOR_ID, name: c.author ?? 'Board' },
      text: c.text,
      ts: this.now(),
      via: 'channel',
    });
  }

  /**
   * The message the lead's turn ended on, as its Stop hook posts it. Shown as
   * the lead's message and never spoken. Every message the turn had taken
   * and not answered moves to `done`. A closing message the chat already
   * shows as this turn's answer is not shown twice.
   *
   * Mirrored rows are stamped with the server's clock when they arrive, not
   * the hook's: the chat's order is the order its pages saw, and a lead on
   * another machine has a clock of its own.
   */
  mirrorTurnEnd(workspaceId: string, agentName: string, text: string): boolean {
    if (!this.isLead(workspaceId, agentName)) return false;
    this.deps.turn?.(workspaceId, 'end');
    const list = this.messages(workspaceId);
    // Only what this turn took: a message acked mid-turn waits for the next.
    // One taken before a restart, or before any turn was seen, is this turn's.
    const current = this.turns.get(workspaceId) ?? Number.POSITIVE_INFINITY;
    for (const m of list) {
      if (m.role !== 'person' || m.state !== 'received') continue;
      if ((this.takenBy.get(m.id) ?? 0) > current) continue;
      this.takenBy.delete(m.id);
      this.record(workspaceId, { ...m, state: 'done' });
    }
    let lastPerson = list.length - 1;
    while (lastPerson >= 0) {
      const m = list[lastPerson];
      if (m && m.role === 'person' && m.via !== 'channel') break;
      lastPerson--;
    }
    const turn = list.slice(lastPerson + 1);
    // The last message the session wrote, already streaming in: the closing
    // message is that one, so it becomes it rather than a second row. A
    // spoken reply is not the terminal's, so it never is.
    const said = turn.filter((m) => m.role === 'agent' && !m.tool && m.via === 'terminal').at(-1);
    for (const m of turn) {
      if (m.streaming && m !== said) this.record(workspaceId, withoutStreaming(m));
    }
    const words = text.trim();
    if (said && !said.turnEnd) {
      return this.record(workspaceId, {
        ...withoutStreaming(said),
        ...(words ? { text: words } : {}),
        turnEnd: true,
      });
    }
    if (!words) return false;
    if (turn.some((m) => m.role === 'agent' && m.text.trim() === words)) return false;
    return this.record(workspaceId, {
      id: this.deps.newId(),
      role: 'agent',
      author: this.leadAuthor(workspaceId, agentName),
      text: words,
      ts: this.now(),
      turnEnd: true,
    });
  }

  /** The lead, as the author of a row its session wrote. */
  leadAuthor(workspaceId: string, agentName: string): { id: string; name: string } {
    const lead = this.deps.leadOf(workspaceId);
    return { id: lead?.agentId ?? agentName, name: lead?.name ?? agentName };
  }

  /**
   * A row of the lead's session (`mirror.ts`), shown on every page now and
   * written to the log once it is whole (`store`). A row still streaming
   * lives in memory only, so a long message costs the log one line.
   */
  showMirrored(workspaceId: string, m: LeadChatMessage, store: boolean): boolean {
    // The hooks are async and the Stop note is not, so a message's last
    // flush can land after its turn ended. It keeps the closing mark, and
    // its whole text (the Stop note's is cut shorter) replaces the note's.
    const list = this.messages(workspaceId);
    const had = list.find((x) => x.id === m.id);
    const closing = had?.turnEnd ? had : store && !had ? closingRowOf(list, m.text) : undefined;
    if (closing) {
      if (!store) return true;
      return this.record(workspaceId, {
        ...withoutStreaming(m),
        id: closing.id,
        ts: closing.ts,
        turnEnd: true,
      });
    }
    if (store) return this.record(workspaceId, m);
    this.hold(workspaceId, m);
    return true;
  }

  private reply(w: Waiting, text: string, written?: boolean): void {
    const list = this.messages(w.workspaceId);
    const asked = list.find((m) => m.id === w.messageId);
    if (asked) this.record(w.workspaceId, { ...asked, state: 'answered' });
    this.takenBy.delete(w.messageId);
    this.record(w.workspaceId, {
      id: this.deps.newId(),
      role: 'agent',
      author: { id: w.agentId, name: this.deps.leadOf(w.workspaceId)?.name ?? w.agentId },
      text,
      ts: this.now(),
      replyTo: w.messageId,
      ...(written ? { written: true as const } : {}),
    });
  }

  private messages(workspaceId: string): StoredMessage[] {
    const held = this.boards.get(workspaceId);
    if (held) return held;
    const { messages: list, complete } = this.deps.log.loadBoard(workspaceId);
    this.boards.set(workspaceId, list);
    if (complete) this.complete.add(workspaceId);
    // The questions still open when the server last stopped.
    for (const m of list) {
      if (m.queueId && m.sentTo && m.state !== 'answered') {
        this.waiting.set(m.queueId, { workspaceId, messageId: m.id, agentId: m.sentTo });
      }
    }
    return list;
  }

  private record(workspaceId: string, given: StoredMessage): boolean {
    const m = this.placed(workspaceId, given);
    if (!this.deps.log.append(workspaceId, m)) return false;
    this.hold(workspaceId, m);
    return true;
  }

  /**
   * A row keeps the place it first took, and a new row goes after every row
   * already here: two arriving in the same millisecond would otherwise be
   * ordered by their random ids, and a reply could sort above its question.
   */
  private placed(workspaceId: string, m: StoredMessage): StoredMessage {
    const list = this.messages(workspaceId);
    const prev = list.find((x) => x.id === m.id);
    if (prev) return prev.ts === m.ts ? m : { ...m, ts: prev.ts };
    const last = list.at(-1);
    return last && m.ts <= last.ts ? { ...m, ts: last.ts + 1 } : m;
  }

  private hold(workspaceId: string, given: StoredMessage): void {
    const m = this.placed(workspaceId, given);
    const list = this.messages(workspaceId).filter((x) => x.id !== m.id);
    list.push(m);
    list.sort(compareLeadChatEntries);
    if (list.length > LEAD_CHAT_KEEP) {
      list.splice(0, list.length - LEAD_CHAT_KEEP);
      this.complete.delete(workspaceId);
    }
    this.boards.set(workspaceId, list);
    this.deps.broadcast(workspaceId, {
      event: LEAD_CHAT_EVENT,
      workspaceId,
      message: publicMessage(m),
    });
  }
}
