/**
 * Name a voice from the notes page: "label `speaker` of meeting `meetingId`
 * is `name`", asked over HTTP, during the meeting or after it.
 *
 * The page holds no audio socket (a meeting runs from the lead chat), so
 * this is its only rename channel, and it has to cover both states:
 *
 * - ENDED. The store appends the name to the meeting's index line and the
 *   notes sink rewrites every note already written (`onRelabel`).
 * - LIVE. The store refuses, because the running notes session must also
 *   learn the name or its next tick writes the placeholder back. The rename
 *   is handed to whichever relay holds the meeting, which makes the same two
 *   calls a `name_speaker` frame makes. The name is then read back off the
 *   record: a meeting that stopped between the store's answer and the
 *   hand-off ignores the name, and the request falls through to the ENDED
 *   path rather than answering 200 with nothing saved.
 *
 * ONE LABEL, ONE MEETING. A tag in the notes carries the engine's label
 * ("remote:A") and not the meeting it came from, and the rewrite is keyed on
 * the label across the whole doc. Labels restart every session, so on a doc
 * where another meeting also carried this label the rename would rename that
 * meeting's voice in the notes too. That is refused as `ambiguous`, before
 * anything is written.
 */
import {
  normalizeSpeakerName,
  speakerDisplayName,
  speakerIsGuess,
  speakerProseName,
  speakerSureName,
} from '@claude-workspaces/core';
import type { NotesRelabel } from './meeting-notes.ts';
import type { MeetingStore } from './meetings.ts';

/** A relay that may hold the live meeting: the audio relay or the bot relay. */
export interface LiveSpeakerNamer {
  nameSpeakerLive(docId: string, meetingId: string, speaker: string, name: string): boolean;
}

export interface SpeakerRenameDeps {
  store: Pick<MeetingStore, 'list' | 'transcript' | 'nameSpeakerLater'>;
  /** Asked in order; the first that holds the meeting takes the name. */
  live: readonly LiveSpeakerNamer[];
  /** The notes sink's backwards rewrite, for a meeting that has ended. */
  onRelabel?: ((relabel: NotesRelabel) => void) | undefined;
}

export interface SpeakerRenameArgs {
  docId: string;
  meetingId: string;
  speaker: string;
  name: string;
}

export type SpeakerRenameResult =
  | { ok: true; speakers: Record<string, string> }
  | { ok: false; status: 400 | 404 | 409; error: string };

/** Whether a meeting had a voice with this label. */
function carried(
  store: Pick<MeetingStore, 'transcript'>,
  docId: string,
  m: { meetingId: string; speakers?: Record<string, string> },
  speaker: string,
): boolean {
  return (
    speaker in (m.speakers ?? {}) ||
    store.transcript(docId, m.meetingId).some((t) => t.speaker === speaker)
  );
}

/** Whether another meeting in this doc also had a voice with this label. */
export function labelElsewhere(
  store: Pick<MeetingStore, 'list' | 'transcript'>,
  docId: string,
  meetingId: string,
  speaker: string,
): boolean {
  return store
    .list(docId)
    .some((m) => m.meetingId !== meetingId && carried(store, docId, m, speaker));
}

export function renameMeetingSpeaker(
  deps: SpeakerRenameDeps,
  asked: SpeakerRenameArgs,
): SpeakerRenameResult {
  const { store } = deps;
  // A person's word settles a name: the "?" belongs to the note-taker's guess.
  const args = { ...asked, name: speakerSureName(asked.name) };
  const { docId, meetingId, speaker, name } = args;
  const meetings = store.list(docId);
  if (!meetings.some((m) => m.meetingId === meetingId)) {
    return { ok: false, status: 404, error: 'meeting not found' };
  }
  const meeting = meetings.find((m) => m.meetingId === meetingId);
  if (!carried(store, docId, meeting ?? { meetingId }, speaker)) {
    return { ok: false, status: 400, error: 'that speaker is not in this meeting' };
  }
  if (labelElsewhere(store, docId, meetingId, speaker)) {
    return {
      ok: false,
      status: 409,
      error: 'ambiguous: another meeting in these notes has a voice with this label',
    };
  }

  const first = store.nameSpeakerLater(args);
  if (!first.ok && first.reason === 'recording') {
    const handed = deps.live.some((relay) =>
      relay.nameSpeakerLive(docId, meetingId, speaker, name),
    );
    if (!handed) {
      return { ok: false, status: 409, error: 'meeting is live and no session here holds it' };
    }
    const speakers = store.list(docId).find((m) => m.meetingId === meetingId)?.speakers ?? {};
    if (speakers[speaker] === normalizeSpeakerName(name)) return { ok: true, speakers };
    // The session had stopped under us and ignored the name: the meeting is
    // over now, so the ENDED path takes it.
    return finishEnded(deps, args, store.nameSpeakerLater(args));
  }
  return finishEnded(deps, args, first);
}

function finishEnded(
  deps: SpeakerRenameDeps,
  args: SpeakerRenameArgs,
  result: ReturnType<MeetingStore['nameSpeakerLater']>,
): SpeakerRenameResult {
  const { docId, meetingId, speaker } = args;
  if (!result.ok) {
    if (result.reason === 'unknown_meeting') {
      return { ok: false, status: 404, error: 'meeting not found' };
    }
    if (result.reason === 'recording') {
      return { ok: false, status: 409, error: 'meeting is live and no session here holds it' };
    }
    // A placeholder is not a name: "Room Speaker C" is what this voice is
    // called when nobody has named it, and saving it as an answer is how
    // that string came back as somebody's name.
    if (result.reason === 'not_a_name') {
      return { ok: false, status: 400, error: 'that is a placeholder, not a name' };
    }
    return { ok: false, status: 400, error: 'that speaker is not in this meeting' };
  }
  // The rename reaches backwards, exactly as a live one does — same relabel,
  // same sink. `from` is what the composer actually wrote (the prior name, or
  // the placeholder), read BEFORE the map moved.
  const names = result.speakers;
  const shown = speakerDisplayName(speaker, result.priorNames);
  const from = speakerProseName(speaker, result.priorNames);
  const to = speakerDisplayName(speaker, names);
  for (const [label, guess] of Object.entries(result.priorNames)) {
    // A guess this name proved wrong. Its tags say so too, unless another
    // meeting here has a voice with that label: the tags cannot tell them apart.
    if (label in names || labelElsewhere(deps.store, docId, meetingId, label)) continue;
    deps.onRelabel?.({
      docId,
      meetingId,
      label,
      from: guess,
      to: speakerDisplayName(label, names),
      rewriteUntagged: false,
    });
  }
  if (shown !== to && deps.onRelabel) {
    // Two voices can collide on one name; then the words in the notes do not
    // say which voice they were, and only tagged mentions — which carry the
    // label — are rewritten. Same narrowing, same reason as the live
    // session's.
    const labels = new Set([
      ...deps.store.transcript(docId, meetingId).flatMap((t) => (t.speaker ? [t.speaker] : [])),
      ...Object.keys(names),
    ]);
    const ambiguous = [...labels].some(
      (label) => label !== speaker && speakerDisplayName(label, names) === from,
    );
    deps.onRelabel({
      docId,
      meetingId,
      label: speaker,
      from,
      to,
      rewriteUntagged: !ambiguous && !speakerIsGuess(to),
    });
  }
  return { ok: true, speakers: names };
}
