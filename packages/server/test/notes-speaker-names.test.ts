/**
 * Voices named from what the conversation shows.
 *
 * The first half holds the checks on what the model claims. The second
 * replays an invented meeting through the shipped note-taker: the real
 * prompt, the real reply parser, the real session and the real doc writes,
 * with only the HTTP answer scripted.
 *
 * All fixtures are synthetic. The repo is public.
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { prose } from '@claude-workspaces/core';
import { createHaikuNotesComposer } from '../src/meeting-notes-composer.ts';
import type { NotesComposeInput } from '../src/meeting-notes.ts';
import { labelElsewhere } from '../src/meeting-speaker-rename.ts';
import { MeetingStore } from '../src/meetings.ts';
import { createVoiceNaming, voiceNamesDirective } from '../src/notes-speaker-names.ts';
import { addNotes, createNotesTickHarness } from './notes-tick-harness.ts';

const claim = (speaker: string, name: string, sure = true) => ({ speaker, name, sure });

describe('what becomes of a claimed name', () => {
  const started = (names: Record<string, string> = {}) => {
    const naming = createVoiceNaming(names);
    naming.heard([
      { speaker: 'A', text: 'Bob, how is the survey going?' },
      { speaker: 'B', text: 'Nearly done.' },
    ]);
    return naming;
  };
  const quiet = { turns: [], recent: [] };

  it('settles a name the voice gives as its own', () => {
    for (const text of [
      "Hi, I'm Alice from Riverbend.",
      'Hello, my name is Alice.',
      'Alice here.',
    ]) {
      const naming = createVoiceNaming({});
      const turns = [{ speaker: 'A', text }];
      naming.heard(turns);
      expect(naming.judge([claim('A', 'Alice')], { turns, recent: [] })).toEqual([
        { speaker: 'A', name: 'Alice' },
      ]);
    }
  });

  it('keeps a name somebody else said as a guess, however sure the model is', () => {
    expect(started().judge([claim('B', 'Bob')], quiet)).toEqual([{ speaker: 'B', name: 'Bob?' }]);
  });

  it('settles a guess when the conversation supports it a second time', () => {
    const naming = started({ B: 'Bob?' });
    expect(naming.judge([claim('B', 'Bob')], quiet)).toEqual([]);
    const again = { turns: [{ speaker: 'A', text: 'Thanks, Bob.' }], recent: [] };
    expect(naming.judge([claim('B', 'Bob', false)], again)).toEqual([]);
    expect(naming.judge([claim('B', 'Bob')], again)).toEqual([{ speaker: 'B', name: 'Bob' }]);
  });

  it('never changes a name a person gave, and stops asking about that voice', () => {
    const names: Record<string, string> = {};
    const naming = started(names);
    expect(naming.voices().map((v) => v.label)).toEqual(['A', 'B']);
    // The person answers while a compose is out: the map moved under it.
    names.B = 'Alice';
    expect(naming.judge([claim('B', 'Bob')], quiet)).toEqual([]);
    expect(naming.voices().map((v) => v.label)).toEqual(['A']);
  });

  it('drops a name nobody said, a voice nobody heard, and words that are not names', () => {
    const naming = started();
    for (const bad of [
      claim('B', 'Alice'),
      claim('Z', 'Bob'),
      claim('B', 'Speaker B'),
      claim('B', 'Unknown'),
      claim('B', 'Bob who runs the whole survey'),
    ]) {
      expect(naming.judge([bad], quiet)).toEqual([]);
    }
  });

  it('keeps only as much of a name as was said', () => {
    const turns = [{ speaker: 'A', text: 'Alice here.' }];
    const naming = createVoiceNaming({});
    naming.heard(turns);
    const claims = [{ speaker: 'A', name: 'Alice Riverbend', sure: true }];
    expect(naming.judge(claims, { turns, recent: [] })).toEqual([{ speaker: 'A', name: 'Alice' }]);
  });

  it('takes the fuller name when it is listed and nobody else there shares the first', () => {
    const turns = [{ speaker: 'A', text: 'Alice here.' }];
    const settledWith = (...known: string[]) => {
      const naming = createVoiceNaming({}, () => known);
      naming.heard(turns);
      return naming.judge([claim('A', 'alice riverbend')], { turns, recent: [] })[0]?.name;
    };
    expect(settledWith('Alice', 'Alice Riverbend', 'Bob')).toBe('Alice Riverbend');
    expect(settledWith('Alice Riverbend', 'Alice Saltmarsh')).toBe('alice');
    expect(settledWith('Bob')).toBe('alice');
    // Listed and never said: still nobody's name.
    const quietOnes = createVoiceNaming({}, () => ['Bob Riverbend']);
    quietOnes.heard(turns);
    expect(quietOnes.judge([claim('A', 'Bob Riverbend')], { turns, recent: [] })).toEqual([]);
  });

  it('gives one name to one voice', () => {
    expect(started().judge([claim('B', 'Bob'), claim('A', 'Bob')], quiet)).toEqual([
      { speaker: 'B', name: 'Bob?' },
    ]);
    expect(started({ B: 'Bob' }).judge([claim('A', 'Bob')], quiet)).toEqual([]);
  });

  it('asks about a guessed voice with its guess, and about nobody once all are named', () => {
    const directive = voiceNamesDirective(started({ A: 'Alice', B: 'Bob?' }).voices());
    expect(directive).toContain('- B, perhaps Bob: "Nearly done."');
    expect(directive).not.toContain('- A');
    expect(voiceNamesDirective(started({ A: 'Alice', B: 'Bob' }).voices())).toBeNull();
  });
});

/**
 * The shipped composer behind a scripted reply. `names` is what the model
 * answers about the voices on each tick; its notes are one tagged bullet per
 * turn, written with whatever name the transcript line showed it.
 */
function shippedNoteTaker(names: Record<number, unknown[]>) {
  const prompts: string[] = [];
  let reply = '[]';
  const composer = createHaikuNotesComposer({
    apiKey: 'k-test',
    fetchImpl: (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        messages: Array<{ content: Array<{ text: string }> }>;
      };
      prompts.push((body.messages[0]?.content ?? []).map((b) => b.text).join(''));
      return new Response(JSON.stringify({ content: [{ type: 'text', text: reply }] }));
    }) as typeof fetch,
  });
  const compose = (input: NotesComposeInput, tick: number): Promise<readonly prose.BlockEdit[]> => {
    const bullets = input.tick.turns
      .map((t) => `- [@${t.speaker}](speaker:${t.speakerLabel}) ${t.text}`)
      .join('\n');
    reply = JSON.stringify([...addNotes(input, bullets), ...(names[tick] ?? [])]);
    if (!composer) throw new Error('no composer');
    return composer.compose(input);
  };
  return { compose, prompts };
}

const entry = (speaker: string, name: string, sure: boolean) => ({
  op: 'name_speaker',
  speaker,
  name,
  sure,
});

describe('the next recording on the same doc', () => {
  it('keeps the names a person gave and not the ones the notes found', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cw-speaker-carry-'));
    try {
      const store = new MeetingStore(dir);
      const start = () => {
        const meeting = store.start({
          docId: 'd-1',
          engine: 'mock',
          sampleRate: 16_000,
          mode: 'conversation',
        });
        if (!meeting) throw new Error('no meeting');
        return meeting;
      };
      const first = start();
      first.recordTurn(0, 'Alice here.', 'A');
      first.nameSpeaker('A', 'Alice', 'notes');
      first.nameSpeaker('B', 'Bob');
      expect(labelElsewhere(store, 'd-1', first.meetingId, 'A')).toBe(false);
      first.stop();
      const second = start();
      expect(second.speakerNames).toEqual({ B: 'Bob' });
      expect(labelElsewhere(store, 'd-1', second.meetingId, 'A')).toBe(true);
      expect(labelElsewhere(store, 'd-1', second.meetingId, 'C')).toBe(false);
      second.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('a meeting replayed through the shipped note-taker', () => {
  it('takes a guess back when another voice turns out to be that person', async () => {
    const model = shippedNoteTaker({
      1: [entry('A', 'Alice', false)],
      2: [entry('B', 'Alice Riverbend', true)],
    });
    const h = createNotesTickHarness({
      compose: model.compose,
      voiceDeps: { knownNames: async () => ['Alice Riverbend'] },
    });
    await h.speak(
      { speaker: 'A', text: 'Is Alice on the call?' },
      { speaker: 'B', text: 'The survey closes on Friday.' },
    );
    expect(h.notes()).toContain('[@Alice?](speaker:A');
    await h.speak({ speaker: 'B', text: "Yes, I'm Alice." }, { speaker: 'A', text: 'Good.' });
    await h.end();
    expect(h.notes()).not.toContain('Alice?](');
    expect(h.notes()).toMatch(/\[@Speaker A\]\(speaker:A[^)]*\) Is Alice on the call/);
    expect(h.notes()).toMatch(/\[@Alice Riverbend\]\(speaker:B[^)]*\) The survey closes/);
    // The list is compared on the server and never sent.
    expect(model.prompts.join('')).not.toContain('Riverbend');
    expect(h.errors).toEqual([]);
  });

  it('names every voice, and renames the notes written before it knew', async () => {
    const named: Array<{ speaker: string; name: string }> = [];
    const model = shippedNoteTaker({
      2: [entry('A', 'Alice', true), entry('B', 'Bob', true)],
      3: [entry('B', 'Bob', true)],
    });
    const h = createNotesTickHarness({
      compose: model.compose,
      voiceDeps: { onSpeakerNamed: (n) => named.push(n) },
    });

    const first = await h.speak(
      { speaker: 'A', text: 'The Harborlight survey closes on Friday.' },
      { speaker: 'B', text: 'We have forty answers so far.' },
    );
    expect(first.notes).toContain('[@Speaker B](speaker:B');

    await h.speak(
      {
        speaker: 'A',
        text: "I'm Alice, I run the Riverbend side. Bob, can you send it out again?",
      },
      { speaker: 'B', text: 'Yes, tonight.' },
    );
    // Alice said it of herself; Bob was called by name, so his is a guess.
    const second = h.notes();
    expect(second).not.toContain('Speaker A');
    expect(second).not.toContain('Speaker B');
    expect(second).toMatch(/\[@Alice\]\(speaker:A[^)]*\) The Harborlight survey/);
    expect(second).toMatch(/\[@Bob\?\]\(speaker:B[^)]*\) We have forty answers/);

    await h.speak(
      { speaker: 'A', text: 'Thanks, Bob.' },
      { speaker: 'B', text: 'Saltmarsh is next.' },
    );
    await h.end();
    const notes = h.notes();
    expect(notes).not.toContain('Bob?');
    expect(notes).toMatch(/\[@Bob\]\(speaker:B[^)]*\) We have forty answers/);
    expect(notes).toMatch(/\[@Bob\]\(speaker:B[^)]*\) Saltmarsh is next/);
    expect(named).toEqual([
      { speaker: 'A', name: 'Alice' },
      { speaker: 'B', name: 'Bob?' },
      { speaker: 'B', name: 'Bob' },
    ]);
    expect(h.errors).toEqual([]);
    // Asked about the voice still in doubt, and about no other.
    expect(model.prompts[2]).toContain('- B, perhaps Bob:');
    expect(model.prompts[2]).not.toContain('- A: "');
  });

  it('leaves a sentence ending in the guessed name alone when the guess is settled', async () => {
    const model = shippedNoteTaker({ 1: [entry('B', 'Bob', false)] });
    const h = createNotesTickHarness({ compose: model.compose });
    await h.speak(
      { speaker: 'A', text: 'Who can ask Bob?' },
      { speaker: 'B', text: 'I can take it.' },
    );
    expect(h.notes()).toContain('[@Bob?](speaker:B');
    h.nameSpeaker('B', 'Saltmarsh');
    await h.end();
    expect(h.notes()).toContain('Who can ask Bob?');
    expect(h.notes()).toMatch(/\[@Saltmarsh\]\(speaker:B[^)]*\) I can take it/);
  });

  it("changes no note when another meeting's voice has the same label", async () => {
    const named: unknown[] = [];
    const model = shippedNoteTaker({ 2: [entry('A', 'Alice', true), entry('B', 'Bob', false)] });
    const h = createNotesTickHarness({
      compose: model.compose,
      voiceDeps: { onSpeakerNamed: (n) => named.push(n), labelElsewhere: () => true },
    });
    await h.speak({ speaker: 'A', text: 'Hello.' }, { speaker: 'B', text: 'Harborlight.' });
    await h.speak(
      { speaker: 'A', text: "I'm Alice. Bob, are you there?" },
      { speaker: 'B', text: 'Yes.' },
    );
    await h.end();
    expect(h.notes()).toMatch(/\[@Speaker A\]\(speaker:A[^)]*\) Hello/);
    expect(h.notes()).toMatch(/\[@Alice\]\(speaker:A[^)]*\) I'm Alice/);
    expect(named).toEqual([{ speaker: 'A', name: 'Alice' }]);
  });

  it('keeps a guess out of plain sentences, and settles those with the name', async () => {
    const h = createNotesTickHarness({
      compose: (input, tick) => {
        if (tick > 1) input.onSpeakers?.([{ speaker: 'B', name: 'Bob', sure: false }]);
        return tick === 1 ? addNotes(input, '- Speaker B will send the survey') : [];
      },
    });
    await h.speak({ speaker: 'A', text: 'Who sends it?' }, { speaker: 'B', text: 'I will.' });
    await h.speak({ speaker: 'A', text: 'Thanks, Bob.' }, { speaker: 'B', text: 'Sure.' });
    expect(h.notes()).toContain('Speaker B will send the survey');
    h.nameSpeaker('B', 'Alice');
    await h.end();
    expect(h.notes()).toContain('Alice will send the survey');
  });

  it('asks nothing in a solo meeting, and a reply that only names a voice is no failure', async () => {
    const solo = shippedNoteTaker({});
    const one = createNotesTickHarness({ compose: solo.compose });
    await one.speak({ speaker: 'A', text: 'The Harborlight survey closes on Friday.' });
    expect(solo.prompts[0]).not.toContain('WHO IS SPEAKING');

    const named: unknown[] = [];
    const model = shippedNoteTaker({});
    const h = createNotesTickHarness({
      compose: async (input, tick) => {
        if (tick > 1) return model.compose(input, tick);
        const only = createHaikuNotesComposer({
          apiKey: 'k-test',
          fetchImpl: (async () =>
            new Response(
              JSON.stringify({
                content: [{ type: 'text', text: JSON.stringify([entry('A', 'Alice', true)]) }],
              }),
            )) as unknown as typeof fetch,
        });
        return only ? only.compose(input) : [];
      },
      voiceDeps: { onSpeakerNamed: (n) => named.push(n) },
    });
    await h.speak({ speaker: 'A', text: 'Alice here.' }, { speaker: 'B', text: 'Hello.' });
    expect(named).toEqual([{ speaker: 'A', name: 'Alice' }]);
    expect(h.errors).toEqual([]);
  });
});
