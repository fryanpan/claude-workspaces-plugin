/**
 * Setups 3 (Gemini Live) and 4 (an ElevenLabs agent) hear the room through
 * their own microphones too, so room talk they hear files nothing, while a
 * request said or tapped still reaches the board (`spoken-reply/addressed.ts`).
 * Every engine is a fake and a stub judge stands in for Haiku.
 */
import { describe, expect, it } from 'bun:test';
import type { SpokenServerMessage } from '@claude-workspaces/core/spoken-reply';
import type { AddressJudge } from '../src/spoken-reply/addressed.ts';
import { AgentCallbacks } from '../src/spoken-reply/agent-llm.ts';
import { SpokenAnswerer, type SpokenBoard } from '../src/spoken-reply/answer.ts';
import type { AgentEvents, ElevenLabsAgent } from '../src/spoken-reply/elevenlabs-agent.ts';
import type { GeminiLive, GeminiLiveEvents } from '../src/spoken-reply/gemini-live.ts';
import { SpokenSession } from '../src/spoken-reply/session.ts';
import { SpokenTimings } from '../src/spoken-reply/timings.ts';
import type { TranscriptionOpenOpts } from '../src/transcribe.ts';
import { waitFor } from './wait-for.ts';

const ROOM_TALK = 'Riverbend, put your shoes on.';
const REQUEST = 'Move the Harborlight review to the top of the list.';

function rig(now?: () => number) {
  const routed: string[] = [];
  const asked: string[] = [];
  const board: SpokenBoard = {
    async handle(_ws, req) {
      routed.push(req.transcript);
      return { ok: true, route: 'fast-path', ack: 'The board answered.' };
    },
    goalStatus: () => undefined,
    goals: () => [],
  };
  const judge: AddressJudge = async (_system, user) => {
    asked.push(user);
    return user.includes(ROOM_TALK) ? 'NOT' : 'ADDRESSED';
  };
  const answerer = new SpokenAnswerer(board, 'w1', undefined, undefined, undefined, judge);

  const opened: TranscriptionOpenOpts[] = [];
  let gemini: GeminiLiveEvents | null = null;
  const tools: string[] = [];
  const live: GeminiLive = {
    name: 'fake-gemini',
    async open({ events }) {
      gemini = events;
      return {
        sendAudio: () => {},
        activityStart: () => {},
        activityEnd: () => {},
        endStream: () => {},
        sendText: () => {},
        answerTool: (id, r) => tools.push(`${id}:${String(r.spoken)}`),
        close: () => {},
      };
    },
  };
  let agentEvents: AgentEvents | null = null;
  let token = '';
  const agent: ElevenLabsAgent = {
    name: 'fake-agent',
    async open(o) {
      agentEvents = o.events;
      token = o.callbackToken;
      return { outputRate: 16_000, sendAudio: () => {}, sendText: () => {}, close: () => {} };
    },
  };
  const callbacks = new AgentCallbacks();
  const json: SpokenServerMessage[] = [];
  const s = new SpokenSession({
    engines: {
      listener: {
        name: 'fake',
        async open(o) {
          opened.push(o);
          return { send: () => {}, close: async () => {} };
        },
      },
      voices: { 1: null, 2: null },
      gemini: live,
      agent: { live: agent, llmSecret: 'placeholder-secret' },
    },
    agentCallbacks: callbacks,
    answerer,
    timings: new SpokenTimings(undefined, () => {}),
    provenActor: { id: 'known-alice', name: 'Alice' },
    readOnly: false,
    parseContext: () => undefined,
    sendJson: (m) => json.push(m),
    sendAudio: () => {},
    ...(now ? { now } : {}),
  });
  const send = (m: unknown) => s.onText(JSON.stringify(m));
  const working = () => json.filter((m) => m.type === 'working').length;
  return {
    ...{ s, send, routed, asked, opened, tools, json, callbacks, working, answerer },
    get geminiOpen() {
      return gemini !== null;
    },
    get gemini() {
      if (!gemini) throw new Error('Gemini not open');
      return gemini;
    },
    get agentEvents() {
      if (!agentEvents) throw new Error('agent not open');
      return agentEvents;
    },
    get token() {
      return token;
    },
  };
}

describe('setup 3 ignores people in the room', () => {
  it('a turn Soniox hears is judged before it reaches the board or says "working"', async () => {
    const h = rig();
    h.send({ type: 'start', setup: 3, mode: 'tap' });
    await waitFor(() => h.opened.length === 1, { describe: 'Soniox open' });
    h.opened[0]?.onTurn({ turn: 0, text: ROOM_TALK, final: true });
    await waitFor(() => h.asked.length === 1, { describe: 'the judge was asked' });
    h.gemini.onToolCall('c1', ROOM_TALK);
    await waitFor(() => h.tools.length === 1, { describe: 'the tool answered' });
    expect(h.tools).toEqual(['c1:']);
    expect(h.routed).toEqual([]);
    expect(h.working()).toBe(0);

    h.send({ type: 'start', setup: 3, mode: 'tap' });
    await waitFor(() => h.opened.length === 2, { describe: 'Soniox reopened' });
    h.opened[1]?.onTurn({ turn: 0, text: REQUEST, final: true });
    await waitFor(() => h.routed.length === 1, { describe: 'the board was asked' });
    expect(h.routed).toEqual([REQUEST]);
    expect(h.working()).toBe(1);
  });

  // The span is what lets another page of the speaker's match the same
  // speech (`one-voice.ts`), so a turn this page turns down can be taken back.
  it('a turn Soniox hears is judged with when it was heard', async () => {
    const h = rig();
    const spans: unknown[] = [];
    const answer = h.answerer.answer.bind(h.answerer);
    h.answerer.answer = (...a) => {
      spans.push(a[4]?.span);
      return answer(...a);
    };
    h.send({ type: 'start', setup: 3, mode: 'tap' });
    await waitFor(() => h.opened.length === 1, { describe: 'Soniox open' });
    h.opened[0]?.onTurn({ turn: 0, text: REQUEST, final: true });
    await waitFor(() => spans.length === 1, { describe: 'the turn was answered' });
    expect(spans[0]).toEqual({ from: expect.any(Number), to: expect.any(Number) });
  });

  it('a question Gemini calls over first is judged; a tapped one is not', async () => {
    const h = rig();
    h.send({ type: 'start', setup: 3, mode: 'hold' });
    await waitFor(() => h.geminiOpen, { describe: 'Gemini open' });
    h.gemini.onToolCall('c1', ROOM_TALK);
    await waitFor(() => h.tools.length === 1, { describe: 'the tool answered' });
    expect(h.tools).toEqual(['c1:']);
    expect(h.routed).toEqual([]);

    h.send({ type: 'say', text: ROOM_TALK });
    h.gemini.onToolCall('c2', ROOM_TALK);
    await waitFor(() => h.routed.length === 1, {
      describe: 'the tapped question reached the board',
    });
    expect(h.asked).toHaveLength(1);
  });
});

describe('setup 4 ignores people in the room', () => {
  // The span is what matches another page's copy of the same speech
  // (`one-voice.ts`): each said turn is dated by its own transcript, and a
  // tapped one, which no microphone heard, carries none.
  it('a said turn is judged with when its transcript came; a tapped one has no span', async () => {
    let clock = 1_000;
    const h = rig(() => clock);
    const spans: unknown[] = [];
    const answer = h.answerer.answer.bind(h.answerer);
    h.answerer.answer = (...a) => {
      spans.push(a[4]?.span);
      return answer(...a);
    };
    h.send({ type: 'start', setup: 4, mode: 'tap' });
    await waitFor(() => h.token !== '', { describe: 'the agent opened' });
    h.agentEvents.onUserTranscript(REQUEST);
    clock = 1_400;
    await h.callbacks.answer(h.token, REQUEST);
    h.send({ type: 'say', text: REQUEST });
    await h.callbacks.answer(h.token, REQUEST);
    h.send({ type: 'start', setup: 4, mode: 'tap' });
    clock = 9_000;
    h.agentEvents.onUserTranscript(REQUEST);
    await h.callbacks.answer(h.token, REQUEST);
    expect(spans).toEqual([{ from: 1_000, to: 1_000 }, undefined, { from: 9_000, to: 9_000 }]);
  });

  it('a question the agent heard is judged; a tapped one is not', async () => {
    const h = rig();
    h.send({ type: 'start', setup: 4, mode: 'tap' });
    await waitFor(() => h.token !== '', { describe: 'the agent opened' });
    h.agentEvents.onUserTranscript(ROOM_TALK);
    expect(await h.callbacks.answer(h.token, ROOM_TALK)).toBe('');
    expect(h.routed).toEqual([]);
    expect(h.working()).toBe(0);

    h.send({ type: 'say', text: ROOM_TALK });
    await h.callbacks.answer(h.token, ROOM_TALK);
    expect(h.routed).toEqual([ROOM_TALK]);
    expect(h.asked).toHaveLength(1);
    expect(h.working()).toBe(1);

    h.send({ type: 'start', setup: 4, mode: 'tap' });
    h.agentEvents.onUserTranscript(REQUEST);
    await h.callbacks.answer(h.token, REQUEST);
    expect(h.routed).toEqual([ROOM_TALK, REQUEST]);
  });
});
