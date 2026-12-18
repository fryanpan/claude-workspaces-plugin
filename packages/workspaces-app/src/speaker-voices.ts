/**
 * Where the reassign menu's voices come from.
 *
 * The doc does not know its own meeting's cast: a note carries the labels it
 * happens to mention, and the voice you need is often the one the note got
 * WRONG — so a roster built from the doc's own tags would be missing exactly
 * the entry a correction needs. The meetings API knows: it has the names a
 * person gave and the transcript that says who said what.
 *
 * The most recent meeting only. A doc can carry several, and a tag does not
 * record which one it came from; asking every meeting for its transcript
 * would be several requests to answer one tap, and offering a voice from a
 * meeting three weeks ago is not the correction anybody is reaching for.
 */

import {
  type FoldedAnswer,
  type RosterVoice,
  foldTranscriptRows,
  speakerDisplayName,
  speakerRoster,
} from '@claude-workspaces/core';
import { api } from './doc-path.ts';

interface MeetingSummary {
  meetingId: string;
  startedAt?: number;
  speakers?: Record<string, string>;
}

/** The latest meeting's cast, with the meeting it came from. */
export interface DocSpeakers {
  meetingId: string;
  voices: RosterVoice[];
}

/**
 * One settled turn as the meeting record carries it.
 *
 * Every field but the words is optional because this is a JSON body written
 * by whatever server version stored the meeting, not a value this page built.
 */
interface RecordTurn {
  text: string;
  turn?: number;
  speaker?: string;
  ts?: number;
}

/**
 * One stretch where a capture was not listening, as the record carries it.
 *
 * `to` is null while the outage is still open — a meeting that ended with a
 * stream still down — and absent on a record that stored neither end.
 */
interface RecordGap {
  from?: number;
  to?: number | null;
}

interface MeetingRecord {
  speakers?: Record<string, string>;
  transcript?: RecordTurn[];
  gaps?: RecordGap[];
}

/** The doc's latest meeting, record and all. Null when it has never held one. */
async function latestMeeting(
  docId: string,
  fetchImpl: typeof fetch,
  onMeeting?: (meetingId: string, calendar: boolean) => void,
): Promise<{ summary: MeetingSummary; record: MeetingRecord } | null> {
  const listed = await fetchImpl(api(`docs/${encodeURIComponent(docId)}/meetings`));
  if (!listed.ok) throw new Error(`meetings ${listed.status}`);
  const body = (await listed.json()) as { meetings?: MeetingSummary[]; calendar?: boolean };
  const meetings = body.meetings ?? [];
  if (meetings.length === 0) return null;
  // Latest by start, falling back to the order the index returned when a row
  // predates `startedAt` — an older record is still a usable roster.
  const summary = meetings.reduce((best, m) =>
    (m.startedAt ?? 0) >= (best.startedAt ?? 0) ? m : best,
  );
  onMeeting?.(summary.meetingId, body.calendar === true);
  const detail = await fetchImpl(
    api(`docs/${encodeURIComponent(docId)}/meetings/${encodeURIComponent(summary.meetingId)}`),
  );
  if (!detail.ok) throw new Error(`meeting ${detail.status}`);
  return { summary, record: (await detail.json()) as MeetingRecord };
}

/**
 * The voices of this doc's latest meeting — and WHICH meeting, because a
 * rename after the meeting is addressed to it. Null if the doc has never
 * held one. `onMeeting` hears which meeting it is before its record is read,
 * and whether a calendar is connected that may know who was invited.
 */
export async function loadDocSpeakers(
  docId: string,
  fetchImpl: typeof fetch = fetch,
  onMeeting?: (meetingId: string, calendar: boolean) => void,
): Promise<DocSpeakers | null> {
  const latest = await latestMeeting(docId, fetchImpl, onMeeting);
  if (!latest) return null;
  const { summary, record } = latest;
  return {
    meetingId: summary.meetingId,
    voices: speakerRoster(record.transcript ?? [], record.speakers ?? summary.speakers ?? {}),
  };
}

/**
 * The doc's roster, held so a tap does not have to wait for it.
 *
 * WHY A CACHE AT ALL. `loadDocSpeakers` is two sequential requests — list the
 * doc's meetings, then fetch the latest meeting's whole record, transcript
 * and all — and the reassign menu used to make both of them at the moment the
 * person tapped a name. That is a menu with a wait in it every time it opens,
 * on an answer that is already in memory: the strip loads exactly the same
 * roster when the doc mounts.
 *
 * So the cache is shared between them. `peek` is what the menu paints on the
 * tap; `load` is the refresh behind it, and it is deduped, so a menu opened
 * during the mount's own load rides that request rather than starting a
 * second one. A failed refresh leaves the last good answer in place: what is
 * on screen came from the same server a moment ago.
 */
export interface DocSpeakersCache {
  peek(): DocSpeakers | null;
  load(): Promise<DocSpeakers | null>;
  /**
   * Which meeting the doc is in NOW — the strip knows, because it is the
   * thing that starts and stops them. `null` says a boundary has passed and
   * the new meeting has not named itself yet, which is a reason to hold
   * nothing rather than a reason to keep what was there.
   */
  meetingChanged(meetingId: string | null): void;
}

export function createDocSpeakersCache(
  docId: string,
  fetchImpl: typeof fetch = fetch,
): DocSpeakersCache {
  let held: DocSpeakers | null = null;
  let inFlight: Promise<DocSpeakers | null> | null = null;
  /** The meeting the doc is in, once something has said. Null until then —
   *  and on a freshly opened doc that is exactly right: whatever the server
   *  calls the latest meeting is the one this page is about. */
  let current: string | null = null;
  /** A boundary has passed whose meeting has no id yet. Nothing is current,
   *  so nothing may be served: this is the window Codex found, where the
   *  previous meeting's cast was still on offer under the finger. */
  let unknown = false;
  /** Which meeting a load was asked on behalf of. An answer that arrives
   *  after the boundary is about the meeting before it. */
  let era = 0;
  return {
    peek: () => {
      if (held === null || unknown) return null;
      return current === null || held.meetingId === current ? held : null;
    },
    load(): Promise<DocSpeakers | null> {
      if (inFlight) return inFlight;
      const mine = era;
      const run = loadDocSpeakers(docId, fetchImpl)
        .then((fresh) => {
          // A doc that has never held a meeting answers null, and that is an
          // answer: it replaces whatever was held.
          if (mine === era) held = fresh;
          return fresh;
        })
        .finally(() => {
          if (inFlight === run) inFlight = null;
        });
      inFlight = run;
      return run;
    },
    meetingChanged(meetingId: string | null): void {
      era += 1;
      // Whatever is in flight belongs to the era that just ended; the next
      // ask starts a request of its own rather than riding that one.
      inFlight = null;
      current = meetingId;
      unknown = meetingId === null;
      if (held !== null && held.meetingId !== meetingId) held = null;
    },
  };
}

/**
 * One line of the panel, which is a ROW of the transcript rather than a turn.
 *
 * The distinction is the whole point of the fold: a run of acknowledgement
 * from one voice rides on the row it answered instead of taking rows of its
 * own, and a row too long to read breaks at a pause into chunks that are not
 * separate turns and must not be dressed as them.
 */
export interface TranscriptLine {
  /**
   * `[HH:MM:SSZ] Rowan Pike: words` — the raw record's own grammar, minus its
   * leading bullet. A continuation carries its words alone: the turn settled
   * once and the voice has not changed, so writing either again would say a
   * second turn happened.
   */
  text: string;
  /** True on chunks two onwards of a row that was broken at a pause. */
  continued?: boolean;
  /** What was said back, already joined: `Rowan Pike: yeah · right`. */
  answers?: string;
}

/** The words of this doc's latest meeting, ready to render. */
export interface DocTranscript {
  meetingId: string;
  lines: TranscriptLine[];
}

/**
 * WHAT THE MEETING ACTUALLY HEARD, for the panel to offer once it is over.
 *
 * The notes are the reviewed record and the doc carries them; this is the
 * unreviewed one, and until now the only copy a person could reach was the
 * `-raw-transcript.md` file beside the server's data dir — which is to say,
 * nowhere, for anyone not on the box. A bot meeting made that plain: the
 * words went past and left no trace anybody could open.
 *
 * Fetched when the panel is opened rather than held from mount, so a meeting
 * that has just ended is the one it shows.
 */
export async function loadDocTranscript(
  docId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<DocTranscript | null> {
  const latest = await latestMeeting(docId, fetchImpl);
  if (!latest) return null;
  const names = latest.record.speakers ?? latest.summary.speakers ?? {};
  const turns = latest.record.transcript ?? [];
  const nameOf = (label: string | undefined): string =>
    label === undefined ? 'Speaker 1' : speakerDisplayName(label, names);
  const lines: TranscriptLine[] = [];
  // A fold may not reach across a hole in the record. The moment a capture
  // died and the moment it came back are both places where the next thing
  // said is not an answer to the last thing shown — and the record carries
  // those moments, so this surface has to honour them exactly as the file
  // does, or the two disagree about what was said back to what.
  const barriers: number[] = [];
  for (const gap of latest.record.gaps ?? []) {
    if (typeof gap.from === 'number') barriers.push(gap.from);
    if (typeof gap.to === 'number') barriers.push(gap.to);
  }
  // THE SAME FOLD THE FILE GETS, off the same decision function. This page
  // built its own row list until 2026-09-15, which made it the second place
  // that decided what a row is — and the one a person actually watches.
  for (const row of foldTranscriptRows(turns, { barriers })) {
    const clock = row.ts === undefined ? '' : `[${clockOf(row.ts)}] `;
    lines.push({
      text: `${clock}${nameOf(row.speaker)}: ${oneLine(row.text)}`,
      ...(row.answers.length > 0 && row.continued.length === 0
        ? { answers: joinAnswers(row.answers, nameOf) }
        : {}),
    });
    row.continued.forEach((chunk, i) => {
      const last = i === row.continued.length - 1;
      lines.push({
        text: oneLine(chunk),
        continued: true,
        // The answers ride on the LAST chunk, because that is the words they
        // were said over.
        ...(last && row.answers.length > 0 ? { answers: joinAnswers(row.answers, nameOf) } : {}),
      });
    });
  }
  return { meetingId: latest.summary.meetingId, lines };
}

/** `HH:MM:SSZ`, the clock the raw record's bullets carry. */
function clockOf(ts: number): string {
  return `${new Date(ts).toISOString().slice(11, 19)}Z`;
}

/** A turn's text on one line, however the engine wrapped it. */
function oneLine(text: string): string {
  return text.replace(/\s*\n\s*/g, ' ').trim();
}

/**
 * What was said back to a row: `Rowan Pike: yeah · right; Alex Reyes: mhm`.
 *
 * Grouped by voice and in the order it was said, so a reader can still tell
 * who agreed with what. Deliberately the same shape the file's italic
 * annotation uses, minus the markdown it cannot render here.
 */
function joinAnswers(
  answers: readonly FoldedAnswer[],
  nameOf: (label: string | undefined) => string,
): string {
  const groups: string[] = [];
  let openName: string | null = null;
  let said: string[] = [];
  const close = (): void => {
    if (openName !== null) groups.push(`${openName}: ${said.join(' \u00b7 ')}`);
  };
  for (const answer of answers) {
    const name = nameOf(answer.speaker);
    if (name !== openName) {
      close();
      openName = name;
      said = [];
    }
    said.push(oneLine(answer.text));
  }
  close();
  return groups.join('; ');
}

/** The voices of this doc's latest meeting, or none if it has never had one. */
export async function loadDocVoices(
  docId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<RosterVoice[]> {
  return (await loadDocSpeakers(docId, fetchImpl))?.voices ?? [];
}

/**
 * Name a voice on a meeting that already ended — the strip's fallback once
 * the audio socket (the live rename channel) is gone. True when the server
 * recorded it; false is a refusal the caller must surface, because a name
 * that only ever lands on the screen reads as saved.
 */
export async function postSpeakerName(
  args: { docId: string; meetingId: string; speaker: string; name: string },
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  return (await sendSpeakerName(args, fetchImpl)).ok;
}

/** The same request, keeping the response so a caller can say why. */
export function sendSpeakerName(
  args: { docId: string; meetingId: string; speaker: string; name: string },
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  return fetchImpl(
    api(
      `docs/${encodeURIComponent(args.docId)}/meetings/${encodeURIComponent(args.meetingId)}/speakers`,
    ),
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ speaker: args.speaker, name: args.name }),
    },
  );
}
