/**
 * The meeting Claude's two rules and what it does once both pass, with the
 * board, the voice and the call all fakes.
 */
import { describe, expect, it } from 'bun:test';
import {
  MEETING_SPOKEN_MAX_WORDS,
  MeetingClaude,
  type MeetingUtterance,
  createMeetingClaude,
  isOwner,
  spokenLine,
  wakeRequest,
} from '../src/meeting-claude.ts';
import type { RecallClient } from '../src/recall.ts';
import { type SpokenAnswerer, type SpokenBoard, shapedAnswer } from '../src/spoken-reply/answer.ts';
import { LeadAnswers } from '../src/spoken-reply/lead-answer.ts';
import { SpokenReplyRelay } from '../src/spoken-reply/relay.ts';
import type { SpokenTimings } from '../src/spoken-reply/timings.ts';
import type { SpokenVoice } from '../src/spoken-reply/tts.ts';
import { waitFor } from './wait-for.ts';

const OWNER = 'riverbend@example.test';

describe('the wake phrase', () => {
  it('takes the request after "Claude," and its spoken variants', () => {
    expect(wakeRequest('Claude, what is next?')).toBe('what is next?');
    expect(wakeRequest('Hey Claude, what is next?')).toBe('what is next?');
    expect(wakeRequest('Okay, Claude. Status update.')).toBe('Status update.');
    expect(wakeRequest('claude — what is blocked?')).toBe('what is blocked?');
  });

  it('is not a mention, a near-miss, or the name with nothing asked', () => {
    for (const text of [
      'What is next?',
      'Ask Claude, what is next?',
      'Cloud, what is next?',
      'Claudia, what is next?',
      "Claude's list says what is next.",
      'Claude is taking notes.',
      'Claude,',
      'Claude.',
    ]) {
      expect(wakeRequest(text), text).toBeNull();
    }
  });
});

describe('who counts as the owner', () => {
  it('is the participant whose email matches, in any case', () => {
    expect(isOwner({ name: null, email: 'Riverbend@Example.test' }, OWNER)).toBe(true);
  });

  it('fails closed: no email, another email, or no owner configured', () => {
    expect(isOwner({ name: 'Riverbend', email: null }, OWNER)).toBe(false);
    expect(isOwner({ name: 'Riverbend', email: 'saltmarsh@example.test' }, OWNER)).toBe(false);
    expect(isOwner({ name: 'Riverbend', email: null }, null)).toBe(false);
    expect(isOwner({ name: 'Riverbend', email: '' }, '')).toBe(false);
  });
});

describe('the line said', () => {
  it('is the first point, cut at the word cap', () => {
    const long = Array.from({ length: 40 }, (_, i) => `w${i}`).join(' ');
    const said = spokenLine({
      spoken: long,
      points: [{ say: long }],
      detail: [],
      asking: false,
      route: 'x',
    });
    expect(said.split(' ')).toHaveLength(MEETING_SPOKEN_MAX_WORDS);
    expect(said.endsWith('…')).toBe(true);
  });
});

function utterance(text: string, notes: string[]): MeetingUtterance {
  return {
    docId: 'd-1',
    botId: 'bot_1',
    speaker: { name: 'Riverbend', email: OWNER },
    text,
    note: (m) => notes.push(m),
  };
}

const answerer = (said: string, route = 'fast-path', gate?: Promise<void>): SpokenAnswerer =>
  ({
    ask: async () => {
      await gate;
      return shapedAnswer(said, route, ['More below.']);
    },
  }) as unknown as SpokenAnswerer;

describe('answering', () => {
  it('writes the minute even when the voice fails, and nothing for an answer with none', async () => {
    const notes: string[] = [];
    const broken: SpokenVoice = {
      name: 'broken',
      speak: () => Promise.reject(new Error('voice down')),
    };
    const logged: string[] = [];
    const claude = new MeetingClaude({
      ownerEmail: OWNER,
      answererFor: () => answerer('Moved "Berth" from todo to done.', 'fast-path-action'),
      actor: () => ({ id: 'o', name: 'Riverbend' }),
      voice: broken,
      play: () => Promise.reject(new Error('never reached')),
      log: (l) => logged.push(l),
    });
    expect(await claude.heard(utterance('Claude, mark the berth done.', notes))).toBe('answered');
    expect(notes).toEqual(['- Claude: “Berth”: todo → done']);
    expect(logged.join(' ')).toContain('voice down');

    const quiet = new MeetingClaude({
      ownerEmail: OWNER,
      answererFor: () => answerer('Two tasks wait on you.'),
      actor: () => ({ id: 'o', name: 'Riverbend' }),
      voice: null,
      play: async () => {},
    });
    const none: string[] = [];
    expect(await quiet.heard(utterance('Claude, what waits?', none))).toBe('answered');
    expect(none).toEqual([]);
  });

  it('drops a second request while the first is still being said', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const played: number[] = [];
    const claude = new MeetingClaude({
      ownerEmail: OWNER,
      answererFor: () => answerer('Done.', 'fast-path', gate),
      actor: () => ({ id: 'o', name: 'Riverbend' }),
      voice: { name: 'v', speak: async (t, on) => on(new TextEncoder().encode(t)) },
      play: async (_b, mp3) => {
        played.push(mp3.length);
      },
    });
    const first = claude.heard(utterance('Claude, one?', []));
    expect(await claude.heard(utterance('Claude, two?', []))).toBe('busy');
    release();
    expect(await first).toBe('answered');
    expect(played).toHaveLength(1);
  });

  it('says so when no board holds the meeting', async () => {
    const notes: string[] = [];
    const said: string[] = [];
    const claude = new MeetingClaude({
      ownerEmail: OWNER,
      answererFor: () => null,
      actor: () => ({ id: 'o', name: 'Riverbend' }),
      voice: {
        name: 'v',
        speak: async (t, on) => {
          said.push(t);
          on(new Uint8Array(4));
        },
      },
      play: async () => {},
    });
    await claude.heard(utterance('Claude, what is next?', notes));
    expect(said[0]).toContain('not on a board');
    expect(notes).toEqual([]);
  });
});

describe('the server switch', () => {
  const client = { outputAudio: async () => {} } as unknown as RecallClient;
  const base = {
    client,
    voice: null,
    board: () => ({}) as SpokenBoard,
    boardOf: () => 'w-1',
    ownerId: () => 'known-owner',
  };

  it('is off unless switched on, with an owner email and a Recall client', () => {
    expect(createMeetingClaude({ ...base, enabled: false, ownerEmail: OWNER })).toBeNull();
    expect(createMeetingClaude({ ...base, enabled: true, ownerEmail: '' })).toBeNull();
    expect(
      createMeetingClaude({ ...base, enabled: true, ownerEmail: OWNER, client: null }),
    ).toBeNull();
    expect(createMeetingClaude({ ...base, enabled: true, ownerEmail: OWNER })).not.toBeNull();
  });

  it('says in one log line whether it is on, and why not', () => {
    const lines: string[] = [];
    const log = (l: string) => lines.push(l);
    createMeetingClaude({ ...base, enabled: false, ownerEmail: OWNER, log });
    createMeetingClaude({ ...base, enabled: true, ownerEmail: '', log });
    createMeetingClaude({ ...base, enabled: true, ownerEmail: OWNER, client: null, log });
    createMeetingClaude({ ...base, enabled: true, ownerEmail: OWNER, log });
    expect(lines).toEqual([
      '[meeting-claude] off: switched off',
      '[meeting-claude] off: no owner email',
      '[meeting-claude] off: no Recall client',
      '[meeting-claude] on',
    ]);
  });
});

describe("the lead's answer in a bot meeting", () => {
  it('waits while the bot is still saying something, then is said', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const leads = new LeadAnswers();
    const said: string[] = [];
    let first = true;
    const claude = new MeetingClaude({
      ownerEmail: OWNER,
      answererFor: () =>
        ({
          ask: async () => {
            if (first) {
              first = false;
              return { ...shapedAnswer('On it.', 'agent'), awaiting: 'q-1' };
            }
            await gate;
            return shapedAnswer('Two tasks wait on you.', 'fast-path');
          },
        }) as unknown as SpokenAnswerer,
      actor: () => ({ id: 'o', name: 'Riverbend' }),
      voice: { name: 'v', speak: async (t, on) => on(new TextEncoder().encode(t)) },
      play: async (_b, mp3) => {
        said.push(new TextDecoder().decode(mp3));
      },
      lead: { answers: leads, boardOf: () => 'w-1' },
    });
    expect(await claude.heard(utterance('Claude, find the Harborlight date.', []))).toBe(
      'answered',
    );
    const second = claude.heard(utterance('Claude, what waits?', []));
    expect(leads.answer('w-1', 'q-1', 'Friday the 9th.')).toBe(true);
    // Still answering the second request: the lead's line is held.
    expect(said).toEqual(['On it.']);
    release();
    expect(await second).toBe('answered');
    expect(said).toEqual(['On it.', 'Two tasks wait on you.', 'Friday the 9th.']);
  });

  it('says a first reply, then the result, and writes only the result’s minute', async () => {
    const leads = new LeadAnswers();
    const said: string[] = [];
    const notes: string[] = [];
    const claude = new MeetingClaude({
      ownerEmail: OWNER,
      answererFor: () =>
        ({
          ask: async () => ({ ...shapedAnswer('On it.', 'agent'), awaiting: 'q-1' }),
        }) as unknown as SpokenAnswerer,
      actor: () => ({ id: 'o', name: 'Riverbend' }),
      voice: { name: 'v', speak: async (t, on) => on(new TextEncoder().encode(t)) },
      play: async (_b, mp3) => {
        said.push(new TextDecoder().decode(mp3));
      },
      lead: { answers: leads, boardOf: () => 'w-1' },
    });
    await claude.heard(utterance('Claude, find the Harborlight date.', notes));
    const first = ['w-1', 'q-1', 'I’ll read the plan.', undefined, 'lead', undefined] as const;
    expect(leads.answer(...first, false, true)).toBe(true);
    await waitFor(() => said.length === 2, { describe: 'the first reply said' });
    expect(notes).toEqual([]);
    expect(leads.answer('w-1', 'q-1', 'Friday the 9th.', 'Date: the 9th')).toBe(true);
    await waitFor(() => said.length === 3, { describe: 'the result said' });
    expect(said).toEqual(['On it.', 'I’ll read the plan.', 'Friday the 9th.']);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('Date: the 9th');
  });

  it('is reached by the answer route through the relay the sockets use', () => {
    const leads = new LeadAnswers();
    const relay = new SpokenReplyRelay({
      engines: { listener: null, voices: { 1: null, 2: null }, gemini: null },
      board: {} as SpokenBoard,
      timings: {} as SpokenTimings,
      parseContext: () => undefined,
      leads,
    });
    const heard: string[] = [];
    leads.wait('w-1', 'q-1', {}, (a) => heard.push(a.spoken));
    expect(relay.answerRequest('w-1', 'q-1', 'Friday the 9th.')).toBe(true);
    expect(heard).toEqual(['Friday the 9th.']);
  });
});
