/**
 * A tapped question to a board's lead ends at the end of a thought, not at
 * the listener's first end of speech: the request waits out a silence
 * (`AGENT_TURN_PAUSE`), longer after a filler or an unfinished clause, and
 * the words after a pause join it. The listener's end of speech never ends
 * it alone, because the listener calls one in a mid-sentence breath (Bryan,
 * 30 Nov: "cutting me off before i'm done"). Fake listener, fake clock, and
 * a line that records what the lead was handed.
 */
import { describe, expect, it } from 'bun:test';
import type { SpokenServerMessage } from '@claude-workspaces/core/spoken-reply';
import {
  AgentConversation,
  type AgentLine,
  type AgentVoiceFrame,
} from '../src/spoken-reply/agent-conversation.ts';
import { SpokenAnswerer, type SpokenBoard } from '../src/spoken-reply/answer.ts';
import { unfinishedAsk } from '../src/spoken-reply/pause-gate.ts';
import {
  AGENT_TURN_PAUSE,
  SPOKEN_LANGUAGE,
  SPOKEN_TAP_TUNING,
  SpokenSession,
} from '../src/spoken-reply/session.ts';
import { SpokenTimings } from '../src/spoken-reply/timings.ts';
import type { SpokenVoice } from '../src/spoken-reply/tts.ts';
import type { TranscriptionOpenOpts } from '../src/transcribe.ts';
import { fakeClock } from './meeting-session-harness.ts';
import { waitFor } from './wait-for.ts';

const LEAD = 'riverbend-lead';
const MUTE: SpokenVoice = { name: 'mute', async speak() {} };
const BOARD: SpokenBoard = {
  async handle() {
    return { ok: true, route: 'fast-path', ack: 'The board answered.' };
  },
  goalStatus: () => undefined,
  goals: () => [],
};

/** `onDoc`: the page is a doc on this board, where the planning voice listens. */
async function leadSession(onDoc = false) {
  const clock = fakeClock();
  const frames: AgentVoiceFrame[] = [];
  const line: AgentLine = {
    attached: (_ws, id) => (id === LEAD ? { name: 'Riverbend lead' } : undefined),
    deliver: (f) => {
      frames.push(f);
      return 1;
    },
  };
  let n = 0;
  const conversation = new AgentConversation(line, 'w1', () => `id-${++n}`);
  const opened: TranscriptionOpenOpts[] = [];
  const json: SpokenServerMessage[] = [];
  const answerer = new SpokenAnswerer(BOARD, 'w1', undefined, undefined, conversation);
  // A doc on the board is where the planning voice listens (`interview.ts`).
  if (onDoc) answerer.converses = () => true;
  const s = new SpokenSession({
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
    answerer,
    timings: new SpokenTimings(undefined, () => {}),
    provenActor: { id: 'known-alice', name: 'Alice' },
    readOnly: false,
    parseContext: () => (onDoc ? { surface: 'doc', docId: 'd-1' } : undefined),
    sendJson: (m) => json.push(m),
    sendAudio: () => {},
    timers: clock.timers,
  });
  s.onText(JSON.stringify({ type: 'start', setup: 1, mode: 'tap', agent: LEAD }));
  await waitFor(() => opened.length === 1, { describe: 'listener opened' });
  const o = opened[0];
  if (!o) throw new Error('no listener');
  const say = (text: string, final: boolean, language?: string) =>
    o.onTurn({ turn: 0, text, final, ...(language ? { language } : {}) });
  const ended = () => json.filter((m) => m.type === 'turn-end');
  return { clock, frames, say, ended, tuning: o.tuning, language: o.language };
}

describe('a tapped request to the lead', () => {
  it('keeps the listener’s quickest end of speech', async () => {
    const h = await leadSession();
    expect(h.tuning).toEqual(SPOKEN_TAP_TUNING);
  });

  it('a filler pause mid-sentence does not send it: the lead gets the whole sentence once', async () => {
    const h = await leadSession();
    h.say('Hey, can you', false);
    h.say('Hey, can you, uh.', true);
    // A 1.5s thinking pause, then the rest of the sentence.
    h.clock.advanceTo(1500);
    expect(h.ended()).toEqual([]);
    h.say('look at the review for Harborlight', false);
    h.clock.advanceTo(1800);
    h.say('look at the review for Harborlight.', true);
    h.clock.advanceTo(1800 + AGENT_TURN_PAUSE.finishedMs);
    await waitFor(() => h.frames.length === 1, { describe: 'one request reached the lead' });
    expect(h.frames[0]?.transcript).toBe('Hey, can you, uh. look at the review for Harborlight.');
    h.clock.advanceTo(20_000);
    expect(h.frames).toHaveLength(1);
  });

  it('an opener the listener ended on is held for the rest of the request', async () => {
    const h = await leadSession();
    h.say('Hey, in the review.', true);
    h.clock.advanceTo(2000);
    expect(h.ended()).toEqual([]);
    h.say('move Saltmarsh up a row.', true);
    h.clock.advanceTo(2000 + AGENT_TURN_PAUSE.finishedMs);
    await waitFor(() => h.frames.length === 1, { describe: 'one request reached the lead' });
    expect(h.frames[0]?.transcript).toBe('Hey, in the review. move Saltmarsh up a row.');
  });

  it('a 1.5s pause after a sentence the listener ended keeps the request open', async () => {
    const h = await leadSession();
    // The listener ends the turn in the breath: it reads as a finished sentence.
    h.say('In each section they basically have', false);
    h.say('In each section they basically have.', true);
    h.clock.advanceTo(1500);
    // Let a turn that the listener's end of speech ended reach the page.
    await new Promise((r) => setTimeout(r, 0));
    expect(h.ended()).toEqual([]);
    h.say('a summary at the top', false);
    h.clock.advanceTo(2000);
    h.say('a summary at the top.', true);
    h.clock.advanceTo(2000 + AGENT_TURN_PAUSE.finishedMs);
    await waitFor(() => h.frames.length === 1, { describe: 'one request reached the lead' });
    expect(h.frames[0]?.transcript).toBe(
      'In each section they basically have. a summary at the top.',
    );
    h.clock.advanceTo(20_000);
    expect(h.frames).toHaveLength(1);
  });

  it('on a doc page, a 1.5s pause after a sentence the listener ended keeps it open too', async () => {
    const h = await leadSession(true);
    h.say('In each section they basically have.', true);
    h.clock.advanceTo(1500);
    // Let a turn that the listener's end of speech ended reach the page.
    await new Promise((r) => setTimeout(r, 0));
    expect(h.ended()).toEqual([]);
    h.say('a summary at the top.', true);
    h.clock.advanceTo(1500 + AGENT_TURN_PAUSE.finishedMs);
    await waitFor(() => h.frames.length === 1, { describe: 'one request reached the lead' });
    expect(h.frames[0]?.transcript).toBe(
      'In each section they basically have. a summary at the top.',
    );
  });

  it('a finished sentence goes once the speaker has been quiet for the wait', async () => {
    const h = await leadSession();
    h.say('Where are we on the Harborlight deck?', true);
    h.clock.advanceTo(AGENT_TURN_PAUSE.finishedMs - 1);
    expect(h.frames).toEqual([]);
    h.clock.advanceTo(AGENT_TURN_PAUSE.finishedMs);
    await waitFor(() => h.frames.length === 1, { describe: 'sent after the wait' });
    expect(h.frames[0]?.transcript).toBe('Where are we on the Harborlight deck?');
  });

  it('a speaker who trails off and stops is still heard, after the unfinished wait', async () => {
    const h = await leadSession();
    h.say('Can you check the, um.', true);
    h.clock.advanceTo(AGENT_TURN_PAUSE.unfinishedMs - 1);
    expect(h.frames).toEqual([]);
    h.clock.advanceTo(AGENT_TURN_PAUSE.unfinishedMs);
    await waitFor(() => h.frames.length === 1, { describe: 'sent after the wait' });
    expect(h.frames[0]?.transcript).toBe('Can you check the, um.');
  });
});

describe('a short sound the listener heard as another language', () => {
  it('the listener is told the speaker speaks English', async () => {
    const h = await leadSession();
    expect(h.language).toBe(SPOKEN_LANGUAGE);
    expect(SPOKEN_LANGUAGE).toBe('en');
  });

  it('a noise transcribed as one foreign word sends nothing to the lead', async () => {
    const h = await leadSession();
    h.say('嗯', false);
    h.say('嗯', true, 'zh');
    h.clock.advanceTo(20_000);
    expect(h.frames).toEqual([]);
    expect(h.ended()).toEqual([]);
  });

  it('a breath heard as Swedish, then a request: the lead gets only the request', async () => {
    const h = await leadSession();
    h.say('Ja.', true, 'sv');
    h.say('Where are we on the Harborlight deck?', true, 'en');
    h.clock.advanceTo(AGENT_TURN_PAUSE.finishedMs);
    await waitFor(() => h.frames.length === 1, { describe: 'the request reached the lead' });
    expect(h.frames[0]?.transcript).toBe('Where are we on the Harborlight deck?');
  });

  it('an English sentence tagged English goes after the wait', async () => {
    const h = await leadSession();
    h.say('Yeah.', true, 'en');
    h.clock.advanceTo(AGENT_TURN_PAUSE.finishedMs);
    await waitFor(() => h.frames.length === 1, { describe: 'sent after the wait' });
    expect(h.frames[0]?.transcript).toBe('Yeah.');
  });

  it('a long turn tagged another language is still passed on', async () => {
    const h = await leadSession();
    h.say('Pode olhar a revisão de Saltmarsh agora?', true, 'pt');
    h.clock.advanceTo(AGENT_TURN_PAUSE.finishedMs);
    await waitFor(() => h.frames.length === 1, { describe: 'sent after the wait' });
    expect(h.frames[0]?.transcript).toBe('Pode olhar a revisão de Saltmarsh agora?');
  });
});

describe('unfinishedAsk', () => {
  it('reads a filler, a dangling word, a bare "can you" or a lone opener as not yet a request', () => {
    for (const t of [
      'Hey, can you, uh.',
      'Hey, can you',
      'Could you',
      'Hey, in the review.',
      'Okay so.',
      'Look at the',
      'Um.',
    ]) {
      expect(unfinishedAsk(t)).toBe(true);
    }
  });

  it('reads a finished request, or any question, as done', () => {
    for (const t of [
      'Where are we on the Harborlight deck?',
      'Hey, what is blocking Riverbend?',
      'Merge the Saltmarsh PR.',
      'Hey, merge the Saltmarsh PR now please.',
      'Thank you.',
      '',
    ]) {
      expect(unfinishedAsk(t)).toBe(false);
    }
  });
});
