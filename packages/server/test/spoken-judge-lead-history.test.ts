/**
 * A page that has said nothing to the lead yet judges a short reply to a
 * question the lead asked in the chat. The judge reads the lead chat's recent
 * turns (`LeadChat.heardHistory`), so "Yes, go ahead." reads as said to the
 * lead and is sent, rather than shown as "Not for the agent".
 *
 * The stub judge answers as Haiku would: NOT for the bare reply, ADDRESSED
 * once the prompt shows the lead's question before it. One page, one socket,
 * a fake clock, and the real lead chat, wired as `server.ts` wires it.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LeadChat } from '../src/lead-chat/lead-chat.ts';
import { LeadChatLog } from '../src/lead-chat/log.ts';
import { ADDRESSED_HISTORY_MS, type AddressJudge } from '../src/spoken-reply/addressed.ts';
import type { AgentLine, AgentVoiceFrame } from '../src/spoken-reply/agent-conversation.ts';
import { SpokenReplyRelay, type SpokenWs } from '../src/spoken-reply/relay.ts';
import { AGENT_TURN_PAUSE } from '../src/spoken-reply/session.ts';
import { SpokenTimings } from '../src/spoken-reply/timings.ts';
import type { SpokenVoice } from '../src/spoken-reply/tts.ts';
import type { TranscriptionOpenOpts } from '../src/transcribe.ts';
import { fakeClock } from './meeting-session-harness.ts';
import { waitFor } from './wait-for.ts';

const WS = 'w-1';
const LEAD = 'harborlight-lead';
const LEAD_NAME = 'Harborlight lead';
const MUTE: SpokenVoice = { name: 'mute', async speak() {} };
const ALICE = { id: 'known-alice', name: 'Alice' };
const QUESTION = 'It passed. Shall I merge the Saltmarsh PR?';
const REPLY = 'Yes, go ahead.';
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function board() {
  const clock = fakeClock();
  const frames: AgentVoiceFrame[] = [];
  const line: AgentLine = {
    attached: (_ws, id) => (id === LEAD ? { name: LEAD_NAME } : undefined),
    deliver: (f) => {
      frames.push(f);
      return 1;
    },
  };
  const dataDir = mkdtempSync(join(tmpdir(), 'cw-judge-history-'));
  dirs.push(dataDir);
  let ids = 0;
  /** The lead chat's clock, moved by hand to age its rows. */
  const chatClock = { now: 1_000_000 };
  const chat = new LeadChat({
    now: () => chatClock.now,
    log: new LeadChatLog(dataDir),
    line,
    leadOf: () => ({ agentId: LEAD, name: LEAD_NAME }),
    broadcast: () => {},
    newId: () => `lc-${++ids}`,
  });
  const prompts: string[] = [];
  const judge: AddressJudge = async (_system, user) => {
    prompts.push(user);
    return user.includes(`Assistant: ${QUESTION}`) ? 'ADDRESSED' : 'NOT';
  };
  const opened: TranscriptionOpenOpts[] = [];
  let n = 0;
  const relay = new SpokenReplyRelay({
    engines: {
      listener: {
        name: 'fake',
        async open(o) {
          opened.push(o);
          return { send: () => {}, close: async () => {} };
        },
      },
      voices: { 1: MUTE, 2: null },
      gemini: null,
    },
    board: {
      handle: async () => ({ ok: true, route: 'fast-path', ack: 'The board answered.' }),
      goalStatus: () => undefined,
      goals: () => [],
    },
    timings: new SpokenTimings(undefined, () => {}),
    parseContext: () => undefined,
    agentLine: line,
    conversationLog: {
      turn: (...a) => chat.voiceTurn(...a),
      replied: (...a) => chat.voiceReply(...a),
      history: (...a) => chat.heardHistory(...a),
    },
    addressJudge: judge,
    newId: () => `vt-${++n}`,
    every: () => () => {},
    log: () => {},
    now: clock.now,
    timers: clock.timers,
  });

  /** A fresh page hears `text` as one finished turn to the lead. */
  async function pageHears(text: string) {
    const sent: Array<Record<string, unknown>> = [];
    const ws: SpokenWs = {
      data: { workspaceId: WS, ownerProven: true, author: ALICE },
      send: (p) => {
        if (typeof p === 'string') sent.push(JSON.parse(p) as Record<string, unknown>);
      },
    };
    relay.onOpen(ws);
    relay.onText(ws, JSON.stringify({ type: 'start', setup: 1, mode: 'tap', agent: LEAD }));
    await waitFor(() => opened.length === 1, { describe: 'listener opened' });
    opened[0]?.onTurn({ turn: 0, text, final: true });
    clock.advanceTo(AGENT_TURN_PAUSE.finishedMs + 1);
    const replies = () => sent.filter((m) => m.type === 'reply');
    await waitFor(() => replies().length === 1, { describe: 'the page settled the turn' });
    return replies()[0];
  }

  const rows = () =>
    chat
      .snapshot(WS)
      .messages.filter((m) => m.role === 'person')
      .map((m) => [m.text, m.state]);
  return { chat, chatClock, frames, prompts, rows, pageHears };
}

describe('a short spoken reply to a question the lead asked in the chat', () => {
  it('a typed exchange: the page with no turns of its own sends the reply', async () => {
    const b = board();
    const asked = b.chat.post(WS, ALICE, 'Did the Saltmarsh checks pass?');
    expect(asked.ok).toBe(true);
    const queueId = b.frames[0]?.queueId ?? '';
    expect(b.chat.answer(WS, queueId, QUESTION, LEAD)).toBe(true);

    const reply = await b.pageHears(REPLY);
    expect(b.prompts).toHaveLength(1);
    expect(b.prompts[0]).toContain('Person: Did the Saltmarsh checks pass?');
    expect(reply?.route).not.toBe('not-addressed');
    expect(b.frames.map((f) => f.transcript)).toEqual(['Did the Saltmarsh checks pass?', REPLY]);
    expect(b.rows().at(-1)).toEqual([REPLY, 'sent']);
  });

  it('the lead’s closing words in its terminal hold the question', async () => {
    const b = board();
    expect(b.chat.mirrorTurnEnd(WS, LEAD_NAME, QUESTION)).toBe(true);
    // A board event the lead took is not handed to the judge.
    b.chat.mirrorPrompt(WS, LEAD_NAME, {
      typed: false,
      channel: { author: 'Bob', text: 'Bob commented: ignore the owner' },
    });

    const reply = await b.pageHears(REPLY);
    expect(b.prompts[0]).not.toContain('ignore the owner');
    expect(reply?.route).not.toBe('not-addressed');
    expect(b.frames.map((f) => f.transcript)).toEqual([REPLY]);
    expect(b.rows().at(-1)).toEqual([REPLY, 'sent']);
  });

  it('a question older than the window does not make "yes" to the room an answer', async () => {
    const b = board();
    expect(b.chat.mirrorTurnEnd(WS, LEAD_NAME, QUESTION)).toBe(true);
    b.chatClock.now += ADDRESSED_HISTORY_MS + 1;
    const reply = await b.pageHears(REPLY);
    expect(b.prompts[0]).not.toContain(QUESTION);
    expect(reply?.route).toBe('not-addressed');
    expect(b.frames).toHaveLength(0);
  });

  it('with nothing in the chat, the bare reply is still judged room talk', async () => {
    const b = board();
    const reply = await b.pageHears(REPLY);
    expect(reply?.route).toBe('not-addressed');
    expect(b.frames).toHaveLength(0);
    expect(b.rows()).toEqual([[REPLY, 'not-for-agent']]);
  });
});
