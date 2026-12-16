/**
 * Setup 4 (an ElevenLabs agent) with two of the speaker's pages listening:
 * each page holds its own agent conversation, so each hears the same sentence
 * and calls back for it. The sentence is sent to the lead once, and the lead
 * chat shows it once, as sent and then answered, never as "Not for the agent".
 *
 * The page that does not send has no conversation to show its judge, so a
 * short reply reads to it as room talk; the stub judge does exactly that, as
 * in `spoken-one-voice-label.test.ts`. Two pages, two fake agents, a fake
 * clock, and the real lead chat.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LeadChat } from '../src/lead-chat/lead-chat.ts';
import { LeadChatLog } from '../src/lead-chat/log.ts';
import type { AddressJudge } from '../src/spoken-reply/addressed.ts';
import type { AgentLine, AgentVoiceFrame } from '../src/spoken-reply/agent-conversation.ts';
import { AgentCallbacks } from '../src/spoken-reply/agent-llm.ts';
import type { AgentEvents, ElevenLabsAgent } from '../src/spoken-reply/elevenlabs-agent.ts';
import { SpokenReplyRelay, type SpokenWs } from '../src/spoken-reply/relay.ts';
import { SpokenTimings } from '../src/spoken-reply/timings.ts';
import { fakeClock } from './meeting-session-harness.ts';
import { waitFor } from './wait-for.ts';

const WS = 'w-1';
const LEAD = 'harborlight-lead';
const ALICE = { id: 'known-alice', name: 'Alice' };
const REQUEST = 'Merge the Saltmarsh PR.';
const REPLY = 'Yes, go ahead.';
const NEXT = 'Then merge the Riverbend one as well.';
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** `hold` delays the verdict named until the promise it returns settles. */
function board(hold: { verdict: 'NOT' | 'ADDRESSED'; until: () => Promise<unknown> } | null) {
  const clock = fakeClock();
  const frames: AgentVoiceFrame[] = [];
  const line: AgentLine = {
    attached: (_ws, id) => (id === LEAD ? { name: 'Harborlight lead' } : undefined),
    deliver: (f) => {
      frames.push(f);
      return 1;
    },
  };
  const dataDir = mkdtempSync(join(tmpdir(), 'cw-voice-setup4-'));
  dirs.push(dataDir);
  let ids = 0;
  const chat = new LeadChat({
    log: new LeadChatLog(dataDir),
    line,
    leadOf: () => ({ agentId: LEAD, name: 'Harborlight lead' }),
    broadcast: () => {},
    newId: () => `lc-${++ids}`,
  });
  const verdicts: string[] = [];
  const judge: AddressJudge = async (_system, user) => {
    const heard = user.split('Speech just heard:\n')[1]?.split('\n')[0] ?? '';
    const verdict = heard === REPLY && !user.includes('Earlier conversation') ? 'NOT' : 'ADDRESSED';
    if (heard === REPLY && hold?.verdict === verdict) await hold.until();
    verdicts.push(verdict);
    return verdict;
  };
  const conversations: Array<{ events: AgentEvents; token: string }> = [];
  const agent: ElevenLabsAgent = {
    name: 'fake-agent',
    async open(o) {
      conversations.push({ events: o.events, token: o.callbackToken });
      return { outputRate: 16_000, sendAudio: () => {}, sendText: () => {}, close: () => {} };
    },
  };
  const callbacks = new AgentCallbacks();
  let n = 0;
  const relay = new SpokenReplyRelay({
    engines: {
      listener: null,
      voices: { 1: null, 2: null },
      gemini: null,
      agent: { live: agent, llmSecret: 'placeholder-secret' },
    },
    agentCallbacks: callbacks,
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
    },
    addressJudge: judge,
    newId: () => `vt-${++n}`,
    every: () => () => {},
    log: () => {},
    now: clock.now,
    timers: clock.timers,
  });

  async function page() {
    const sent: Array<Record<string, unknown>> = [];
    const ws: SpokenWs = {
      data: { workspaceId: WS, ownerProven: true, author: ALICE },
      send: (p) => {
        if (typeof p === 'string') sent.push(JSON.parse(p) as Record<string, unknown>);
      },
    };
    relay.onOpen(ws);
    const before = conversations.length;
    relay.onText(ws, JSON.stringify({ type: 'start', setup: 4, mode: 'tap', agent: LEAD }));
    await waitFor(() => conversations.length === before + 1, { describe: 'the agent opened' });
    const conversation = conversations[before];
    if (!conversation) throw new Error('no agent conversation');
    /** ElevenLabs calls the turn over and then calls back for its reply. */
    const hears = (text: string): Promise<string> | null => {
      relay.onText(ws, JSON.stringify({ type: 'start', setup: 4, mode: 'tap', agent: LEAD }));
      conversation.events.onUserTranscript(text);
      return callbacks.answer(conversation.token, text);
    };
    /** ElevenLabs calls back again with no new transcript and no start. */
    const callsBack = (text: string): Promise<string> | null =>
      callbacks.answer(conversation.token, text);
    const replies = () => sent.filter((m) => m.type === 'reply');
    const passedOn = () => sent.filter((m) => m.type === 'passed-on').length;
    return { hears, callsBack, replies, passedOn };
  }

  /** Both pages hear the request, then both hear the short reply to it. */
  async function talk() {
    const doc = await page();
    const app = await page();
    clock.advanceTo(1_000);
    await Promise.all([doc.hears(REQUEST), app.hears(REQUEST)]);
    clock.advanceTo(6_000);
    await Promise.all([doc.hears(REPLY), app.hears(REPLY)]);
    return { doc, app };
  }

  const rows = () =>
    chat
      .snapshot(WS)
      .messages.filter((m) => m.role === 'person')
      .map((m) => [m.text, m.state]);
  return { frames, relay, talk, rows, verdicts, chat, page, clock };
}

describe('setup 4: a sentence two of the speaker’s pages hear', () => {
  it('sent first: sent once, one row, answered, and the other page shows nothing', async () => {
    let b: ReturnType<typeof board> | null = null;
    b = board({
      verdict: 'NOT',
      until: () => waitFor(() => b?.frames.length === 2, { describe: 'the reply was sent' }),
    });
    const { app } = await b.talk();
    expect(b.verdicts).toContain('NOT');
    expect(b.frames.map((f) => f.transcript)).toEqual([REQUEST, REPLY]);
    expect(b.rows()).toEqual([
      [REQUEST, 'sent'],
      [REPLY, 'sent'],
    ]);
    // The page that did not send shows nothing for either sentence.
    expect(app.replies().map((r) => r.route)).toEqual(['echo', 'echo']);
    const queueId = b.frames[1]?.queueId ?? '';
    expect(b.relay.answerRequest(WS, queueId, 'Merging now.', undefined, LEAD)).toBe(true);
    await waitFor(() => b?.rows().at(-1)?.[1] === 'answered', { describe: 'answered' });
    expect(b.rows()).toEqual([
      [REQUEST, 'sent'],
      [REPLY, 'answered'],
    ]);
  });

  it('turned down first: the row becomes the sent one, and that page takes its note back', async () => {
    let b: ReturnType<typeof board> | null = null;
    b = board({
      verdict: 'ADDRESSED',
      until: () =>
        waitFor(() => b?.chat.snapshot(WS).messages.some((m) => m.state === 'not-for-agent'), {
          describe: 'the turned-down row was written',
        }),
    });
    const { doc, app } = await b.talk();
    expect(app.replies().at(-1)?.route).toBe('not-addressed');
    expect(app.passedOn()).toBe(1);
    expect(doc.passedOn()).toBe(0);
    expect(b.frames.map((f) => f.transcript)).toEqual([REQUEST, REPLY]);
    expect(b.rows()).toEqual([
      [REQUEST, 'sent'],
      [REPLY, 'sent'],
    ]);
    const queueId = b.frames[1]?.queueId ?? '';
    expect(b.relay.answerRequest(WS, queueId, 'Merging now.', undefined, LEAD)).toBe(true);
    await waitFor(() => b?.rows().at(-1)?.[1] === 'answered', { describe: 'answered' });
    expect(b.rows()).toEqual([
      [REQUEST, 'sent'],
      [REPLY, 'answered'],
    ]);
  });

  // Each page's conversation calls the sentence over at its own time; the
  // pages match within `SAME_VOICE_SLACK_MS`, and further apart they are two.
  it('heard 0.5s apart: sent once; 1.5s apart: sent from both', async () => {
    for (const [gap, sends] of [
      [500, 1],
      [1_500, 2],
    ] as const) {
      const b = board(null);
      const doc = await b.page();
      const app = await b.page();
      b.clock.advanceTo(1_000);
      const first = doc.hears(REQUEST);
      b.clock.advanceTo(1_000 + gap);
      await Promise.all([first, app.hears(REQUEST)]);
      expect(b.frames.map((f) => f.transcript)).toEqual(Array(sends).fill(REQUEST));
    }
  });

  it('a second callback for one turn is still one send', async () => {
    const b = board(null);
    const doc = await b.page();
    const app = await b.page();
    b.clock.advanceTo(1_000);
    await Promise.all([doc.hears(REQUEST), app.hears(REQUEST)]);
    b.clock.advanceTo(3_000);
    await app.callsBack(REQUEST);
    expect(b.frames.map((f) => f.transcript)).toEqual([REQUEST]);
  });

  it('a later callback with no transcript of its own is not taken for an echo', async () => {
    const b = board(null);
    const doc = await b.page();
    const app = await b.page();
    b.clock.advanceTo(1_000);
    await Promise.all([doc.hears(REQUEST), app.hears(REQUEST)]);
    // The next sentence reaches only the app page, with no transcript first.
    b.clock.advanceTo(20_000);
    await app.callsBack(NEXT);
    expect(b.frames.map((f) => f.transcript)).toEqual([REQUEST, NEXT]);
  });
});
