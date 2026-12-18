/**
 * `renameMeetingSpeaker`: the notes page's rename, live or ended, against a
 * real MeetingStore in a temp dir and fake relays. Fixtures are synthetic.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NotesRelabel } from '../src/meeting-notes.ts';
import { type LiveSpeakerNamer, renameMeetingSpeaker } from '../src/meeting-speaker-rename.ts';
import { type ActiveMeeting, MeetingStore } from '../src/meetings.ts';

let dataDir = '';
let store: MeetingStore;
let relabels: NotesRelabel[];

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'cw-speaker-rename-'));
  store = new MeetingStore(dataDir);
  relabels = [];
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

function meeting(docId: string, labels: string[]): ActiveMeeting {
  const m = store.start({ docId, engine: 'mock', sampleRate: 16_000, mode: 'conversation' });
  if (!m) throw new Error('expected a meeting');
  labels.forEach((label, i) => m.recordTurn(i, `Turn ${i} at Harborlight.`, label));
  return m;
}

/** A relay holding `held`, counting what it was handed. */
function holder(held: ActiveMeeting | null, calls: string[]): LiveSpeakerNamer {
  return {
    nameSpeakerLive(docId, meetingId, speaker, name) {
      calls.push(`${docId}/${meetingId}/${speaker}=${name}`);
      if (!held || held.meetingId !== meetingId) return false;
      held.nameSpeaker(speaker, name);
      return true;
    },
  };
}

const deps = (live: LiveSpeakerNamer[]) => ({
  store,
  live,
  onRelabel: (r: NotesRelabel) => relabels.push(r),
});

const namesOf = (docId: string, meetingId: string) =>
  store.list(docId).find((m) => m.meetingId === meetingId)?.speakers;

describe('renaming a voice from the notes page', () => {
  it('after the meeting: records the name and rewrites the notes once', () => {
    const m = meeting('doc-1', ['remote:A', 'remote:B']);
    m.stop();
    const r = renameMeetingSpeaker(deps([]), {
      docId: 'doc-1',
      meetingId: m.meetingId,
      speaker: 'remote:A',
      name: 'Alice',
    });
    expect(r).toEqual({ ok: true, speakers: { 'remote:A': 'Alice' } });
    expect(relabels).toHaveLength(1);
    expect(relabels[0]).toMatchObject({ label: 'remote:A', from: 'Remote Speaker A', to: 'Alice' });
  });

  it('takes the same name back from a voice that was only guessed to have it', () => {
    const m = meeting('doc-1', ['A', 'B']);
    m.nameSpeaker('A', 'Alice?', 'notes');
    m.stop();
    const asked = { docId: 'doc-1', meetingId: m.meetingId, speaker: 'B', name: 'Alice' };
    expect(renameMeetingSpeaker(deps([]), asked)).toEqual({ ok: true, speakers: { B: 'Alice' } });
    expect(namesOf('doc-1', m.meetingId)).toEqual({ B: 'Alice' });
    expect(relabels.map((r) => [r.label, r.to])).toEqual([
      ['A', 'Speaker A'],
      ['B', 'Alice'],
    ]);
  });

  it('during the meeting: hands the name to the relay holding it, and relabels only there', () => {
    const m = meeting('doc-1', ['remote:A']);
    const calls: string[] = [];
    const r = renameMeetingSpeaker(deps([holder(null, []), holder(m, calls)]), {
      docId: 'doc-1',
      meetingId: m.meetingId,
      speaker: 'remote:A',
      name: 'Alice',
    });
    expect(r).toEqual({ ok: true, speakers: { 'remote:A': 'Alice' } });
    expect(calls).toHaveLength(1);
    // The live session does the rewrite; the ended path's sink is not called,
    // so the notes are not rewritten twice.
    expect(relabels).toHaveLength(0);
    m.stop();
  });

  it('during the meeting with no relay holding it: 409, nothing written', () => {
    const m = meeting('doc-1', ['remote:A']);
    const r = renameMeetingSpeaker(deps([holder(null, [])]), {
      docId: 'doc-1',
      meetingId: m.meetingId,
      speaker: 'remote:A',
      name: 'Alice',
    });
    expect(r).toMatchObject({ ok: false, status: 409 });
    expect(namesOf('doc-1', m.meetingId)).toBeUndefined();
    m.stop();
  });

  it('during the meeting, a voice it never carried: 400, and the relay is not asked', () => {
    const m = meeting('doc-1', ['remote:A']);
    const calls: string[] = [];
    const r = renameMeetingSpeaker(deps([holder(m, calls)]), {
      docId: 'doc-1',
      meetingId: m.meetingId,
      speaker: 'remote:C',
      name: 'Alice',
    });
    expect(r).toMatchObject({ ok: false, status: 400 });
    expect(calls).toHaveLength(0);
    m.stop();
  });

  it('a meeting that stops as the name is handed over still keeps the name', () => {
    const m = meeting('doc-1', ['remote:A']);
    // The relay still holds the handle, but the meeting stops first: its
    // `nameSpeaker` then ignores the name.
    const stopping: LiveSpeakerNamer = {
      nameSpeakerLive(_docId, _meetingId, speaker, name) {
        m.stop();
        m.nameSpeaker(speaker, name);
        return true;
      },
    };
    const r = renameMeetingSpeaker(deps([stopping]), {
      docId: 'doc-1',
      meetingId: m.meetingId,
      speaker: 'remote:A',
      name: 'Alice',
    });
    expect(r).toEqual({ ok: true, speakers: { 'remote:A': 'Alice' } });
    expect(namesOf('doc-1', m.meetingId)).toEqual({ 'remote:A': 'Alice' });
    expect(relabels).toHaveLength(1);
  });

  it('a label another meeting in these notes also carried: 409, nothing written', () => {
    const earlier = meeting('doc-1', ['remote:A']);
    earlier.stop();
    const later = meeting('doc-1', ['remote:A', 'remote:B']);
    later.stop();
    const r = renameMeetingSpeaker(deps([]), {
      docId: 'doc-1',
      meetingId: later.meetingId,
      speaker: 'remote:A',
      name: 'Alice',
    });
    expect(r).toMatchObject({ ok: false, status: 409 });
    expect(String(!r.ok && r.error)).toStartWith('ambiguous');
    expect(namesOf('doc-1', later.meetingId)).toBeUndefined();
    expect(relabels).toHaveLength(0);
    // A label only the later meeting had is still renamed.
    expect(
      renameMeetingSpeaker(deps([]), {
        docId: 'doc-1',
        meetingId: later.meetingId,
        speaker: 'remote:B',
        name: 'Bob',
      }).ok,
    ).toBe(true);
  });
});
