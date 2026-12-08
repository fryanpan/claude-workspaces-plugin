/**
 * Talk between people near the speaker files no voice request and gets no
 * spoken reply, while a request said to the agent still goes through
 * (`spoken-reply/addressed.ts`). The phrases stand in for the 10 Nov family
 * talk and the 4 Nov background speech in other languages; none is a real
 * transcript. Fake listener, fake clock, a stub judge in place of Haiku, and
 * a line that records what the lead was handed.
 */
import { describe, expect, it } from 'bun:test';
import type { SpokenServerMessage } from '@claude-workspaces/core/spoken-reply';
import {
  ADDRESSED_SYSTEM,
  type AddressJudge,
  addressedPrompt,
  namesAssistant,
  readAddressed,
  saidToAssistant,
} from '../src/spoken-reply/addressed.ts';
import {
  AgentConversation,
  type AgentLine,
  type AgentVoiceFrame,
} from '../src/spoken-reply/agent-conversation.ts';
import { NOT_ADDRESSED, SpokenAnswerer, type SpokenBoard } from '../src/spoken-reply/answer.ts';
import { FILLER_CUE_AFTER_MS, cueFor } from '../src/spoken-reply/filler-cue.ts';
import { foreignNoise } from '../src/spoken-reply/pause-gate.ts';
import { AGENT_TURN_PAUSE, SPOKEN_TAP_PAUSE, SpokenSession } from '../src/spoken-reply/session.ts';
import { SpokenTimings } from '../src/spoken-reply/timings.ts';
import type { SpokenVoice } from '../src/spoken-reply/tts.ts';
import type { TranscriptionOpenOpts } from '../src/transcribe.ts';
import { fakeClock } from './meeting-session-harness.ts';
import { waitFor } from './wait-for.ts';

const LEAD = 'riverbend-lead';
const HELPER = 'saltmarsh-helper';

/** People in the room talking to each other (as on 10 Nov). */
const ROOM_TALK = [
  'Did you just snort?',
  'Can I go?',
  'Riverbend, put your shoes on.',
  'Bob, can you pass the water?',
];
/** Background speech in other languages (as on 4 Nov). */
const FOREIGN: Array<[string, string]> = [
  ['我们晚上吃什么？', 'zh'],
  ['Hast du den Schlüssel gesehen?', 'de'],
  ['ไปกินข้าวกันไหม', 'th'],
];
const REQUEST = 'Move the Harborlight review to the top of the list.';

/** Stands in for Haiku: NOT for the room's words, ADDRESSED otherwise. */
function stubJudge() {
  const asked: string[] = [];
  const room = new Set([...ROOM_TALK, ...FOREIGN.map(([t]) => t)]);
  const judge: AddressJudge = async (system, user) => {
    expect(system).toBe(ADDRESSED_SYSTEM);
    asked.push(user);
    const heard = user.split('Speech just heard:\n')[1]?.split('\n')[0] ?? '';
    return room.has(heard) ? 'NOT' : 'ADDRESSED';
  };
  return { judge, asked };
}

interface SessionOpts {
  agent: boolean;
  /** In place of the stub judge. */
  judge?: AddressJudge;
  /** In place of the board's instant answer. */
  handle?: () => Promise<void>;
}

async function heardSession(opts: SessionOpts) {
  const clock = fakeClock();
  const spoken: string[] = [];
  const voice: SpokenVoice = {
    name: 'recording',
    async speak(text) {
      spoken.push(text);
    },
  };
  const logged: Array<[string, string]> = [];
  const frames: AgentVoiceFrame[] = [];
  const line: AgentLine = {
    attached: (_ws, id) =>
      id === LEAD
        ? { name: 'Riverbend lead' }
        : id === HELPER
          ? { name: 'Saltmarsh helper' }
          : undefined,
    deliver: (f) => {
      frames.push(f);
      return 1;
    },
  };
  const routed: string[] = [];
  const board: SpokenBoard = {
    async handle(_ws, req) {
      routed.push(req.transcript);
      await opts.handle?.();
      return { ok: true, route: 'fast-path', ack: 'The board answered.' };
    },
    goalStatus: () => undefined,
    goals: () => [],
  };
  let n = 0;
  const conversation = new AgentConversation(line, 'w1', () => `id-${++n}`, Date.now, {
    turn: (_ws, _agent, _actor, text, _queueId, state) => logged.push([text, state]),
    replied: () => {},
  });
  const stub = stubJudge();
  const { asked } = stub;
  const judge = opts.judge ?? stub.judge;
  const answerer = new SpokenAnswerer(board, 'w1', undefined, undefined, conversation, judge);
  const opened: TranscriptionOpenOpts[] = [];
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
      voices: { 1: voice, 2: null },
      gemini: null,
    },
    answerer,
    timings: new SpokenTimings(undefined, () => {}),
    provenActor: { id: 'known-alice', name: 'Alice' },
    readOnly: false,
    parseContext: () => undefined,
    sendJson: (m) => json.push(m),
    sendAudio: () => {},
    timers: clock.timers,
  });
  const pause = opts.agent ? AGENT_TURN_PAUSE : SPOKEN_TAP_PAUSE;
  let at = 0;
  /** One utterance heard by the microphone, then the pause that ends it. */
  /** `agent`: true names the lead; a string names that agent. */
  const start = (agent: boolean | string) => {
    const id = agent === true ? LEAD : agent || undefined;
    s.onText(
      JSON.stringify({ type: 'start', setup: 1, mode: 'tap', ...(id ? { agent: id } : {}) }),
    );
  };
  /** `wait` false: return once the pause has ended the turn. */
  const utter = async (text: string, language = 'en', wait = true) => {
    const before = opened.length;
    start(opts.agent);
    await waitFor(() => opened.length === before + 1, { describe: 'listener opened' });
    const o = opened[before];
    if (!o) throw new Error('no listener');
    o.onTurn({ turn: 0, text, final: true, language });
    at += pause.unfinishedMs + 1000;
    clock.advanceTo(at);
    if (!wait) return;
    await waitFor(() => json.some((m) => m.type === 'reply' && m.route !== 'working'), {
      describe: `a reply to "${text}"`,
    });
  };
  const replies = () =>
    json.filter((m): m is Extract<SpokenServerMessage, { type: 'reply' }> => m.type === 'reply');
  const reset = () => {
    json.length = 0;
  };
  return {
    ...{ s, frames, routed, asked, utter, replies, reset, conversation },
    ...{ clock, spoken, json, logged, start, at: () => at },
  };
}

describe('the voice panel ignores people in the room', () => {
  it('room talk and foreign background speech file no request to the lead; a direct request does', async () => {
    const h = await heardSession({ agent: true });
    for (const t of ROOM_TALK) {
      h.reset();
      await h.utter(t);
      expect(h.replies().map((r) => [r.route, r.spoken])).toEqual([[NOT_ADDRESSED, '']]);
    }
    for (const [t, lang] of FOREIGN) {
      h.reset();
      await h.utter(t, lang);
      expect(h.replies().map((r) => [r.route, r.spoken])).toEqual([[NOT_ADDRESSED, '']]);
    }
    expect(h.frames).toEqual([]);
    // Each foreign sentence reached the judge, which said NOT: none was
    // dropped unread for its language, since the owner may speak it.
    for (const [t, lang] of FOREIGN) {
      expect(h.asked.filter((a) => a.includes(t) && a.includes(`"${lang}"`))).toHaveLength(1);
    }

    h.reset();
    await h.utter(REQUEST);
    expect(h.frames.map((f) => f.transcript)).toEqual([REQUEST]);
    expect(h.replies().map((r) => r.route)).toEqual(['agent']);
    // The lead chat shows the filtered words, marked, so a wrong call shows.
    expect(h.logged).toEqual([
      ...ROOM_TALK.map((t): [string, string] => [t, 'not-for-agent']),
      ...FOREIGN.map(([t]): [string, string] => [t, 'not-for-agent']),
      [REQUEST, 'sent'],
    ]);
  });

  it('a judge still reading when the cue is due plays no cue, and its NOT says nothing', async () => {
    let answer: (v: string) => void = () => {};
    let called = false;
    const judge: AddressJudge = () =>
      new Promise((r) => {
        called = true;
        answer = r;
      });
    const h = await heardSession({ agent: false, judge });
    await h.utter('Can I go?', 'en', false);
    await waitFor(() => called, { describe: 'the judge was asked' });
    h.clock.advanceTo(h.at() + FILLER_CUE_AFTER_MS + 100);
    answer('NOT');
    await waitFor(() => h.replies().length === 1, { describe: 'the quiet reply' });
    expect(h.replies()[0]?.route).toBe(NOT_ADDRESSED);
    expect(h.spoken).toEqual([]);
    expect(h.json.filter((m) => m.type === 'audio-start' || m.type === 'working')).toEqual([]);
  });

  it('a verdict that lands after the speaker went on arms nothing for the new turn', async () => {
    let answer: (v: string) => void = () => {};
    let called = false;
    const judge: AddressJudge = () =>
      new Promise((r) => {
        called = true;
        answer = r;
      });
    const h = await heardSession({ agent: false, judge });
    await h.utter(REQUEST, 'en', false);
    await waitFor(() => called, { describe: 'the judge was asked' });
    h.start(false);
    answer('ADDRESSED');
    await waitFor(() => h.routed.length === 1, { describe: 'the board was asked' });
    expect(h.json.filter((m) => m.type === 'working')).toEqual([]);
  });

  it('a turn the judge passes still gets the cue when the board is slow', async () => {
    let release: () => void = () => {};
    const handle = () =>
      new Promise<void>((r) => {
        release = r;
      });
    const h = await heardSession({ agent: false, handle });
    await h.utter(REQUEST, 'en', false);
    await waitFor(() => h.routed.length === 1, { describe: 'the board was asked' });
    h.clock.advanceTo(h.at() + FILLER_CUE_AFTER_MS + 100);
    await waitFor(() => h.spoken.length === 1, { describe: 'the cue was said' });
    expect(h.spoken[0]).toBe(cueFor(REQUEST));
    release();
  });

  it('words heard for the lead go nowhere when the page names another agent while the judge reads them', async () => {
    let answer: (v: string) => void = () => {};
    let called = false;
    let settled = false;
    const judge: AddressJudge = () =>
      new Promise<string>((r) => {
        called = true;
        answer = r;
      }).finally(() => {
        settled = true;
      });
    const h = await heardSession({ agent: true, judge });
    await h.utter(REQUEST, 'en', false);
    await waitFor(() => called, { describe: 'the judge was asked' });
    h.start(HELPER);
    answer('ADDRESSED');
    await waitFor(() => settled, { describe: 'the judge answered' });
    // Let the answerer finish with the verdict it was handed.
    await new Promise((r) => setTimeout(r, 0));
    expect(h.frames).toEqual([]);
  });

  it('the judge is told the language a foreign turn was heard as', async () => {
    const h = await heardSession({ agent: true });
    await h.utter('Hast du den Schlüssel gesehen?', 'de');
    expect(h.asked[0]).toContain('language "de"');
    expect(h.asked[0]).toContain('speaks "en"');
  });

  it('a turn that names the assistant goes without a model call', async () => {
    const h = await heardSession({ agent: true });
    await h.utter('Claude, can I go?');
    expect(h.asked).toEqual([]);
    expect(h.frames.map((f) => f.transcript)).toEqual(['can I go?']);
  });

  it('a typed turn is never judged: only the microphone hears the room', async () => {
    const h = await heardSession({ agent: true });
    h.s.onText(JSON.stringify({ type: 'start', setup: 1, mode: 'tap', agent: LEAD }));
    h.s.onText(JSON.stringify({ type: 'say', text: 'Can I go?' }));
    await waitFor(() => h.frames.length === 1, { describe: 'the typed turn reached the lead' });
    expect(h.asked).toEqual([]);
  });

  it('the judge reads the conversation, so a reply to the agent’s question counts', async () => {
    const h = await heardSession({ agent: true });
    await h.utter(REQUEST);
    const queueId = h.frames[0]?.queueId ?? '';
    h.conversation.replied(queueId, 'Above Saltmarsh, or at the very top?');
    h.reset();
    await h.utter('At the very top.');
    expect(h.asked[1]).toContain('Assistant: Above Saltmarsh, or at the very top?');
    expect(h.frames).toHaveLength(2);
  });

  it('on the board router, room talk reaches no router and no lead', async () => {
    const h = await heardSession({ agent: false });
    for (const t of ROOM_TALK) {
      h.reset();
      await h.utter(t);
      expect(h.replies().map((r) => r.route)).toEqual([NOT_ADDRESSED]);
    }
    expect(h.routed).toEqual([]);
    h.reset();
    await h.utter(REQUEST);
    expect(h.routed).toEqual([REQUEST]);
  });
});

describe('saidToAssistant', () => {
  const turn = { heard: 'Can I go?', expected: 'en', recent: [] };

  it('takes the judge’s verdict', async () => {
    expect(await saidToAssistant(turn, async () => 'NOT')).toBe(false);
    expect(await saidToAssistant(turn, async () => 'ADDRESSED')).toBe(true);
  });

  it('lets the turn through when the judge fails, is slow, or says neither word', async () => {
    expect(
      await saidToAssistant(turn, async () => {
        throw new Error('HTTP 529');
      }),
    ).toBe(true);
    expect(await saidToAssistant(turn, () => new Promise<string>(() => {}), 20)).toBe(true);
    expect(await saidToAssistant(turn, async () => 'maybe')).toBe(true);
  });

  it('with no judge, every turn goes, as before', async () => {
    expect(await saidToAssistant(turn, undefined)).toBe(true);
  });
});

describe('namesAssistant / readAddressed / addressedPrompt', () => {
  it('a wake word or the agent’s name counts as naming it', () => {
    expect(namesAssistant('Hey Claude, what is next?')).toBe(true);
    expect(namesAssistant('Riverbend lead, look at this', 'Riverbend lead')).toBe(true);
    expect(namesAssistant('Can I go?', 'Riverbend lead')).toBe(false);
    // A word that only starts with a name, or a name owned, is not the name.
    expect(namesAssistant("Claude's phone is ringing")).toBe(false);
    expect(namesAssistant('Claudette, come here')).toBe(false);
    expect(namesAssistant('Ask the Riverbend leader', 'Riverbend lead')).toBe(false);
  });

  it('reads one word, NOT before ADDRESSED', () => {
    expect(readAddressed('NOT')).toBe(false);
    expect(readAddressed(' addressed.')).toBe(true);
    expect(readAddressed('unsure')).toBeNull();
  });

  it('keeps only the last four turns of the conversation', () => {
    const recent = ['one', 'two', 'three', 'four', 'five'].map((text) => ({
      from: 'owner' as const,
      text,
    }));
    const p = addressedPrompt({ heard: 'yes', expected: 'en', recent });
    expect(p).not.toContain('Person: one');
    expect(p).toContain('Person: five');
  });
});

describe('foreignNoise', () => {
  const said = (text: string, language: string) => ({ text, final: true, language });

  it('drops a short sound tagged another language, in any script', () => {
    for (const [t, lang] of [
      ['嗯', 'zh'],
      ['はい', 'ja'],
      ['ครับ', 'th'],
      ['Ja.', 'sv'],
    ] as const) {
      expect(foreignNoise(said(t, lang), 'en')).toBe(true);
    }
  });

  it('passes on a sentence in a script with no spaces, for the judge to read', () => {
    for (const [t, lang] of FOREIGN) expect(foreignNoise(said(t, lang), 'en')).toBe(false);
  });
});
