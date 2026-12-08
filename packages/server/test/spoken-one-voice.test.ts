/**
 * One spoken sentence, heard by two of one person's pages on one board,
 * reaches the agent once (`one-voice.ts`). Two pages, two sockets, each with
 * its own fake listener, on one fake clock; the line counts what the agent
 * was handed.
 */
import { describe, expect, it } from 'bun:test';
import {
  AgentConversation,
  type AgentLine,
  type AgentVoiceFrame,
} from '../src/spoken-reply/agent-conversation.ts';
import { OneVoice, SAME_VOICE_SLACK_MS } from '../src/spoken-reply/one-voice.ts';
import { SpokenReplyRelay, type SpokenWs } from '../src/spoken-reply/relay.ts';
import { AGENT_TURN_PAUSE } from '../src/spoken-reply/session.ts';
import { SpokenTimings } from '../src/spoken-reply/timings.ts';
import type { SpokenVoice } from '../src/spoken-reply/tts.ts';
import type { TranscriptionOpenOpts } from '../src/transcribe.ts';
import { fakeClock } from './meeting-session-harness.ts';
import { waitFor } from './wait-for.ts';

const LEAD = 'harborlight-lead';
const MUTE: SpokenVoice = { name: 'mute', async speak() {} };
const ALICE = { id: 'known-alice', name: 'Alice' };
const BOB = { id: 'known-bob', name: 'Bob' };

function board() {
  const clock = fakeClock();
  const frames: AgentVoiceFrame[] = [];
  const line: AgentLine = {
    attached: (_ws, id) => (id === LEAD ? { name: 'Harborlight lead' } : undefined),
    deliver: (f) => {
      frames.push(f);
      return 1;
    },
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
    newId: () => `vt-${++n}`,
    every: () => () => {},
    log: () => {},
    now: clock.now,
    timers: clock.timers,
  });

  /** A page of `author`'s on this board, listening to the lead. */
  async function page(author: { id: string; name: string }) {
    const sent: Array<Record<string, unknown>> = [];
    const ws: SpokenWs = {
      data: { workspaceId: 'w-1', ownerProven: true, author },
      send: (p) => {
        if (typeof p === 'string') sent.push(JSON.parse(p) as Record<string, unknown>);
      },
    };
    relay.onOpen(ws);
    /** The page's next question: a `start`, and what its listener hears. */
    const listen = async () => {
      const before = opened.length;
      relay.onText(ws, JSON.stringify({ type: 'start', setup: 1, mode: 'tap', agent: LEAD }));
      await waitFor(() => opened.length === before + 1, { describe: 'listener opened' });
      const ears = opened[before];
      if (!ears) throw new Error('no listener');
      return (text: string, final: boolean) => ears.onTurn({ turn: 0, text, final });
    };
    const hear = await listen();
    return { ws, sent, hear, listen };
  }
  return { clock, frames, page, relay };
}

describe('two pages of one person on one board', () => {
  it('one spoken sentence reaches the agent as one request', async () => {
    const b = await board();
    const doc = await b.page(ALICE);
    const app = await b.page(ALICE);
    // Both pages hear the same speech; the second listener lags a little and
    // writes the words a little differently.
    doc.hear('Can you look at the Harborlight', false);
    b.clock.advanceTo(200);
    app.hear('Can you look at the Harborlight', false);
    b.clock.advanceTo(900);
    doc.hear('Can you look at the Harborlight review?', true);
    b.clock.advanceTo(1_100);
    app.hear('Can you look at the harbor light review?', true);
    b.clock.advanceTo(10_000);
    await waitFor(() => [doc, app].every((p) => p.sent.some((m) => m.type === 'reply')), {
      describe: 'both pages answered',
    });
    expect(b.frames.map((f) => f.transcript)).toEqual(['Can you look at the Harborlight review?']);
    // The page whose turn was dropped says nothing and listens again.
    const dropped = app.sent.find((m) => m.type === 'reply');
    expect(dropped?.spoken).toBe('');
  });

  it('the next sentence, said after the first, is a request of its own', async () => {
    const b = await board();
    const doc = await b.page(ALICE);
    const app = await b.page(ALICE);
    doc.hear('Merge the Saltmarsh PR.', true);
    app.hear('Merge the Saltmarsh PR.', true);
    b.clock.advanceTo(AGENT_TURN_PAUSE.finishedMs + 1);
    await waitFor(() => b.frames.length === 1, { describe: 'first request' });
    // Both pages listen again, and both hear the next sentence.
    const later = 6_000;
    b.clock.advanceTo(later);
    const docNext = await doc.listen();
    const appNext = await app.listen();
    docNext('Then open the Riverbend deck.', true);
    appNext('Then open the Riverbend deck.', true);
    b.clock.advanceTo(later + AGENT_TURN_PAUSE.finishedMs + 1);
    await waitFor(() => b.frames.length === 2, { describe: 'second request' });
    b.clock.advanceTo(30_000);
    expect(b.frames.map((f) => f.transcript)).toEqual([
      'Merge the Saltmarsh PR.',
      'Then open the Riverbend deck.',
    ]);
  });

  it('two people talking at once are two requests', async () => {
    const b = await board();
    const alice = await b.page(ALICE);
    const bob = await b.page(BOB);
    alice.hear('Merge the Saltmarsh PR.', true);
    bob.hear('Open the Riverbend deck.', true);
    b.clock.advanceTo(10_000);
    await waitFor(() => b.frames.length === 2, { describe: 'both requests' });
    expect(b.frames.map((f) => f.transcript).sort()).toEqual([
      'Merge the Saltmarsh PR.',
      'Open the Riverbend deck.',
    ]);
  });
});

describe('the agent’s own spoken answer, heard back by a microphone', () => {
  it('is never sent back as a request, from the page that asked or another', async () => {
    const b = await board();
    const doc = await b.page(ALICE);
    const app = await b.page(ALICE);
    doc.hear('Can you add a summary to each section?', true);
    b.clock.advanceTo(AGENT_TURN_PAUSE.finishedMs + 1);
    await waitFor(() => b.frames.length === 1, { describe: 'the request' });
    const queueId = b.frames[0]?.queueId ?? '';
    expect(
      b.relay.answerRequest('w-1', queueId, '[warm] Go ahead when you’re ready.', undefined, LEAD),
    ).toBe(true);
    // The speaker beside the other page plays it; its listener writes it down.
    b.clock.advanceTo(4_000);
    app.hear('Go ahead when you’re ready.', true);
    b.clock.advanceTo(4_000 + AGENT_TURN_PAUSE.finishedMs + 1);
    await waitFor(() => app.sent.some((m) => m.type === 'reply'), { describe: 'the echo ended' });
    // The page that asked hears it too, once it listens again.
    b.clock.advanceTo(8_000);
    const docNext = await doc.listen();
    docNext('Go ahead when you are ready', true);
    b.clock.advanceTo(8_000 + AGENT_TURN_PAUSE.finishedMs + 1);
    // What the person says next still goes.
    b.clock.advanceTo(12_000);
    const appNext = await app.listen();
    appNext('Start with the Riverbend section.', true);
    b.clock.advanceTo(12_000 + AGENT_TURN_PAUSE.finishedMs + 1);
    await waitFor(() => b.frames.length === 2, { describe: 'the next request' });
    b.clock.advanceTo(40_000);
    expect(b.frames.map((f) => f.transcript)).toEqual([
      'Can you add a summary to each section?',
      'Start with the Riverbend section.',
    ]);
  });
});

describe('OneVoice', () => {
  it('keeps the first socket’s turn and drops another socket’s over the same time', () => {
    const v = new OneVoice();
    const a = {};
    const b = {};
    expect(v.claim('alice', a, { from: 0, to: 2_000 })).toBe(true);
    expect(v.claim('alice', b, { from: 300, to: 2_400 })).toBe(false);
    // Within the slack still counts as the same speech.
    expect(v.claim('alice', b, { from: 2_000 + SAME_VOICE_SLACK_MS - 1, to: 4_000 })).toBe(false);
    // The same socket's next turn is never an echo of its own.
    expect(v.claim('alice', a, { from: 2_100, to: 3_000 })).toBe(true);
  });

  it('passes a later turn from another socket, and another person’s at any time', () => {
    const v = new OneVoice();
    const a = {};
    const b = {};
    expect(v.claim('alice', a, { from: 0, to: 2_000 })).toBe(true);
    expect(v.claim('alice', b, { from: 2_000 + SAME_VOICE_SLACK_MS, to: 6_000 })).toBe(true);
    expect(v.claim('bob', b, { from: 0, to: 2_000 })).toBe(true);
  });

  it('a turned-down turn is moot when another socket already passed on the same speech', () => {
    const v = new OneVoice();
    const a = {};
    const b = {};
    const told: string[] = [];
    const tell = (who: string) => () => told.push(who);
    expect(v.claim('alice', a, { from: 0, to: 2_000 })).toBe(true);
    expect(v.turnDown('alice', b, { from: 300, to: 2_400 }, tell('b'))).toBe(true);
    // Its own turn, a later turn, and another person's are not.
    expect(v.turnDown('alice', a, { from: 300, to: 2_400 }, tell('a'))).toBe(false);
    expect(
      v.turnDown('alice', b, { from: 2_000 + SAME_VOICE_SLACK_MS, to: 6_000 }, tell('b2')),
    ).toBe(false);
    expect(v.turnDown('bob', b, { from: 300, to: 2_400 }, tell('bob'))).toBe(false);
    // Turning down claims nothing: the socket's own copy can still be passed
    // on once the first is released.
    v.release('alice', a, { from: 0, to: 2_000 });
    expect(v.claim('alice', b, { from: 300, to: 2_400 })).toBe(true);
    expect(told).toEqual(['a']);
  });

  it('tells a socket that turned a turn down when another socket passes it on later, once', () => {
    const v = new OneVoice();
    const a = {};
    const b = {};
    const told: string[] = [];
    expect(v.turnDown('alice', a, { from: 0, to: 2_000 }, () => told.push('a'))).toBe(false);
    // Its own later turn does not take its verdict back.
    expect(v.claim('alice', a, { from: 300, to: 2_400 })).toBe(true);
    expect(told).toEqual([]);
    expect(v.claim('alice', b, { from: 4_000, to: 5_000 })).toBe(true);
    expect(told).toEqual([]);
    v.release('alice', a, { from: 300, to: 2_400 });
    expect(v.claim('alice', b, { from: 300, to: 2_400 })).toBe(true);
    expect(told).toEqual(['a']);
    v.release('alice', b, { from: 300, to: 2_400 });
    expect(v.claim('alice', b, { from: 300, to: 2_400 })).toBe(true);
    expect(told).toEqual(['a']);
  });

  it('a closed socket is never told', () => {
    const v = new OneVoice();
    const a = {};
    const told: string[] = [];
    v.turnDown('alice', a, { from: 0, to: 2_000 }, () => told.push('a'));
    v.forget(a);
    expect(v.claim('alice', {}, { from: 300, to: 2_400 })).toBe(true);
    expect(told).toEqual([]);
  });

  it('a released claim lets another socket’s copy through', () => {
    const v = new OneVoice();
    const a = {};
    const b = {};
    const span = { from: 0, to: 2_000 };
    expect(v.claim('alice', a, span)).toBe(true);
    v.release('alice', a, span);
    expect(v.claim('alice', b, { from: 300, to: 2_400 })).toBe(true);
  });

  it('a turn that could not be passed on leaves the other page free to pass it on', () => {
    const v = new OneVoice();
    const line = (sent: number | null): AgentLine => ({
      attached: () => ({ name: 'Harborlight lead' }),
      deliver: () => sent,
    });
    const talk = (l: AgentLine, owner: object) => {
      const c = new AgentConversation(
        l,
        'w-1',
        () => 'vt-1',
        Date.now,
        undefined,
        (span) => (v.claim('alice', owner, span) ? () => v.release('alice', owner, span) : null),
      );
      c.address(LEAD);
      return c;
    };
    const span = { from: 0, to: 2_000 };
    expect(talk(line(null), {}).turn('Merge it.', ALICE, undefined, span).kind).toBe('failed');
    expect(talk(line(1), {}).turn('Merge it.', ALICE, undefined, span).kind).toBe('sent');
  });

  it('forgets a closed socket’s turns: an echo needs two sockets open at once', () => {
    const v = new OneVoice();
    const a = {};
    const b = {};
    expect(v.claim('alice', a, { from: 0, to: 2_000 })).toBe(true);
    v.forget(a);
    expect(v.claim('alice', b, { from: 500, to: 2_500 })).toBe(true);
  });
});
