/**
 * A doc's meetings: which one is live, and where the words are kept.
 *
 * WHY THE TRANSCRIPT IS APPEND-ONLY JSONL. The live transcript revises itself
 * — a turn is rewritten in place until the engine settles it — and a file
 * that tracked those revisions would be rewritten several times a second for
 * the length of a meeting, with a torn write costing the whole recording. So
 * only SETTLED turns are written, one line each, and nothing already on disk
 * is ever touched again. A crash costs the sentence in progress, not the
 * meeting; a torn tail line is skipped on read the way `events.jsonl`'s is.
 *
 * WHY THERE IS AN INDEX AND IT IS ALSO APPEND-ONLY. A notes agent arriving
 * afterwards needs to enumerate a doc's meetings without opening every
 * transcript, and a meeting learns its end time an hour after it learns its
 * start. Rewriting the header at stop would be the one mutable file in a
 * durable record; instead the stop appends a second line for the same
 * `meetingId` and a read folds them. Same reason, same shape, no rewrite.
 *
 * Nothing here deletes. Soft delete is project-wide, and a transcript is the
 * least reconstructible thing this server holds — the audio is gone.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  type CaptureMode,
  type CoverageSummary,
  type MeetingStopReason,
  normalizeSpeakerName,
  parseCaptureMode,
  streamsForSource,
} from '@claude-workspaces/core';
import { tracked } from './held-sizes.ts';
import {
  DEFAULT_MEETING_RETENTION,
  type MeetingRetention,
  meetingRetentionKeeps,
  noteMeetingProvider,
  parseMeetingRetention,
} from './meeting-home.ts';
import {
  AudioSink,
  type DocInfoResolver,
  type MeetingJsonAudio,
  type MeetingSource,
  ensureMeetingJson,
  flushRawSegments,
  parseMeetingSource,
  segmentAudioFileName,
  writeCoverageJson,
} from './meeting-raw.ts';
import { staleGuesses } from './notes-speaker-names.ts';

/** One settled turn, as stored. */
export interface TranscriptTurn {
  turn: number;
  text: string;
  /** When the turn settled, not when it was spoken. */
  ts: number;
  /** The engine's label for the voice; names live on the meeting record. */
  speaker?: string;
}

/** A meeting as the index describes it, after folding start and stop. */
export interface MeetingRecord {
  meetingId: string;
  docId: string;
  startedAt: number;
  /** Null while the meeting is live or if the server died holding it. */
  endedAt: number | null;
  engine: string;
  sampleRate: number;
  /**
   * Whether this meeting was opened as a conversation (diarizing) or solo.
   * It is on the record because it is what the meeting COST — the surcharge
   * is per session-hour — and because a transcript with no speaker on any
   * turn otherwise cannot say whether nobody was labelled or nobody spoke.
   * A record written before modes existed reads as `solo`, which is what
   * those sessions were not; see the note in `listMeetings`.
   */
  mode: CaptureMode;
  /** Settled turns at stop. Absent for a meeting that never stopped. */
  turns?: number;
  /** Engine label → the name a person gave it, for THIS meeting only. */
  speakers?: Record<string, string>;
  /**
   * Which recording of this doc it was — the `## Segment N` its raw
   * transcript is written under and the number its audio files carry.
   * Absent on records written before the raw companion existed, which read
   * as their position in the index.
   */
  segment?: number;
  /** How the words arrived. Absent reads as the microphone. */
  source?: MeetingSource;
  /**
   * Who was on the microphone socket, when the client said. What an
   * unlabelled turn is attributed to in the raw transcript.
   */
  participant?: string;
  /**
   * Every time this meeting was picked up again after its socket dropped,
   * oldest first. A resume is a second START of one recording — same id, same
   * transcript file, same notes section — so it cannot be an `endedAt`, and
   * the index says so in its own append-only line rather than by rewriting
   * anything. Absent on every meeting that ran to its end in one go.
   */
  resumedAt?: number[];
  /**
   * Stretches of the meeting where a capture was NOT delivering audio, oldest
   * first. Opened when the browser reports one of its tracks died and closed
   * when the same stream comes back; a gap still open when the meeting stops
   * keeps `to: null`, which is the difference between "it came back" and "it
   * never did" and is exactly the fact a person reading the transcript needs.
   *
   * Absent on every meeting that never lost a stream, which is almost all of
   * them — an empty array here would put a heading over nothing in the raw
   * companion.
   */
  gaps?: MeetingGap[];
  /**
   * Why this meeting ended, when it was not a person ending it.
   *
   * Absent on every ordinary stop — the Stop button, a tab closing, a server
   * shutting down — and `silence` on a recording the server timed out for
   * having heard nothing (`meeting-silence.ts`). It is on the record because
   * a fifteen-minute meeting with two turns in it and a fifteen-minute
   * meeting somebody left running read identically without it.
   */
  endedBy?: MeetingStopReason;
  /**
   * How much of this meeting its project chose to keep, as it stood when the
   * meeting started.
   *
   * On the record because it is the only thing that explains an empty
   * transcript. A meeting whose project keeps nothing reads, on disk and in
   * every list, exactly like one where the engine failed and nobody noticed
   * — and those two want opposite responses from whoever finds them. Absent
   * reads as `transcripts-and-audio`, which is what every meeting recorded
   * before this field existed actually kept.
   */
  retention?: MeetingRetention;
  /**
   * Audio the server received for this meeting, in milliseconds, summed over
   * every leg (one `audioMs` index line per leg, at its stop). The captured
   * half of the coverage stamp; see `core/src/meeting-coverage.ts`. Absent on
   * a meeting recorded before it was counted, and on one that heard nothing.
   */
  audioMs?: number;
}

/**
 * The gap reason the relay writes when the socket stayed up and no audio
 * frame arrived for over a minute (`meeting-coverage-watch.ts`).
 */
export const NO_AUDIO_GAP_REASON = 'no-audio';

/**
 * What a gap the RECONNECT wrote says, where a browser-reported one says
 * `ended` or `muted`.
 *
 * Spelled once and read in two places — `meetings.ts` writes it and
 * `meeting-raw.ts` decides which block a gap belongs to — because those two
 * disagreeing is the drift that puts one outage in the file twice.
 */
export const RECONNECT_GAP_REASON = 'reconnect';

/** One stretch of a meeting during which one capture delivered nothing. */
export interface MeetingGap {
  /** Which capture went quiet — the same id its audio file is named after. */
  stream: string;
  from: number;
  /** Null while it is still down, and for a gap the meeting ended inside. */
  to: number | null;
  /** What the browser said stopped it (`ended`, `muted`). */
  reason?: string;
}

/**
 * The same sanitizer the clobber backups use (doc-store.ts): a docId is
 * caller-supplied and reaches a path here, so everything outside the
 * filename-safe set becomes an underscore before it can mean `..`.
 */
function safeSegment(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]/g, '_');
}

/** Where a doc's meetings live. Exported so tests assert the real path. */
export function meetingDirPath(dataDir: string, docId: string): string {
  return join(dataDir, 'meetings', safeSegment(docId));
}

/** Where one meeting's settled turns live. */
export function meetingTranscriptPath(dataDir: string, docId: string, meetingId: string): string {
  return join(meetingDirPath(dataDir, docId), `${safeSegment(meetingId)}.jsonl`);
}

/**
 * Where this meeting's per-tick timing lines go — beside its transcript, and
 * named after it, so the timings and the words they measure are found
 * together and are deleted together.
 */
export function meetingTimingPath(dataDir: string, docId: string, meetingId: string): string {
  return join(meetingDirPath(dataDir, docId), `${safeSegment(meetingId)}-timing.jsonl`);
}

/**
 * Where the heading id this meeting's notes are written under is kept.
 *
 * Beside the transcript and the timing log, and named after the meeting, for
 * the same reason they are: the three belong to one recording, so they are
 * found together and a folder deleted takes all three.
 */
export function meetingSectionPath(dataDir: string, docId: string, meetingId: string): string {
  return join(meetingDirPath(dataDir, docId), `${safeSegment(meetingId)}-section.json`);
}

/**
 * Where the ids of every block this meeting wrote are kept — the record the
 * notes check reads, because the authorship marks are released at the start
 * of every recording leg (`notes-written-blocks.ts`).
 */
export function meetingWrittenPath(dataDir: string, docId: string, meetingId: string): string {
  return join(meetingDirPath(dataDir, docId), `${safeSegment(meetingId)}-written.json`);
}

/**
 * Where a meeting records which doc its notes go to — the doc it was started
 * on, or a notes doc of its own when that doc held a person's writing
 * (`meeting-notes-target.ts`). Read back on a resume, so a meeting never
 * changes doc between legs.
 */
export function meetingNotesDocPath(dataDir: string, docId: string, meetingId: string): string {
  return join(meetingDirPath(dataDir, docId), `${safeSegment(meetingId)}-notes-doc.json`);
}

/** Where the doc's enumerable list of meetings lives. */
export function meetingIndexPath(dataDir: string, docId: string): string {
  return join(meetingDirPath(dataDir, docId), 'meetings.jsonl');
}

/**
 * A meeting id is the doc plus the moment it started, so the file it names is
 * self-describing on disk and a human reading the data dir can see what they
 * are looking at without opening it.
 */
export function meetingIdFor(docId: string, startedAt: number): string {
  return `m-${safeSegment(docId)}-${startedAt}`;
}

function appendLine(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(value)}\n`);
}

function readJsonl(path: string): Record<string, unknown>[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as Record<string, unknown>];
      } catch {
        // A tail line torn by a crash mid-append must not take the rest of
        // the transcript down with it.
        return [];
      }
    });
}

/** Every meeting a doc has held, oldest first. */
export function listMeetings(dataDir: string, docId: string): MeetingRecord[] {
  const byId = new Map<string, MeetingRecord>();
  for (const row of readJsonl(meetingIndexPath(dataDir, docId))) {
    const meetingId = typeof row.meetingId === 'string' ? row.meetingId : null;
    if (!meetingId) continue;
    const existing = byId.get(meetingId);
    if (!existing) {
      if (typeof row.startedAt !== 'number') continue;
      byId.set(meetingId, {
        meetingId,
        docId,
        startedAt: row.startedAt,
        endedAt: null,
        engine: typeof row.engine === 'string' ? row.engine : 'unknown',
        sampleRate: typeof row.sampleRate === 'number' ? row.sampleRate : 0,
        // Absent is `solo` because that is what the field means now, not
        // what an old line meant: meetings recorded before this field
        // existed all diarized. They are readable as such by their turns
        // carrying labels, and nothing downstream reads this to decide
        // whether to trust one.
        mode: parseCaptureMode(row.mode),
        ...(typeof row.segment === 'number' ? { segment: row.segment } : {}),
        ...(parseMeetingSource(row.source) !== undefined
          ? { source: parseMeetingSource(row.source) as MeetingSource }
          : {}),
        ...(typeof row.participant === 'string' ? { participant: row.participant } : {}),
        ...(parseMeetingRetention(row.retention) !== null
          ? { retention: parseMeetingRetention(row.retention) as MeetingRetention }
          : {}),
      });
      continue;
    }
    // A resume UNDOES an end: the meeting the last line said was over is
    // recording again, under the same id. Read in order, so the stop line the
    // resumed leg eventually writes puts the end back.
    if (typeof row.resumedAt === 'number') {
      existing.endedAt = null;
      existing.resumedAt = [...(existing.resumedAt ?? []), row.resumedAt];
    }
    if (typeof row.endedAt === 'number') existing.endedAt = row.endedAt;
    // Only the value the contract names: an unknown one would put a word into
    // every reader of this record that nothing downstream can render.
    if (row.endedBy === 'silence') existing.endedBy = 'silence';
    if (typeof row.turns === 'number') existing.turns = row.turns;
    if (typeof row.audioMs === 'number') existing.audioMs = (existing.audioMs ?? 0) + row.audioMs;
    // A gap is two append-only lines, opened by one and closed by the other,
    // so a server that dies mid-outage still leaves the gap in the record
    // rather than losing it with the line that would have closed it.
    if (typeof row.gapStream === 'string') {
      const gaps = existing.gaps ?? [];
      if (typeof row.gapFrom === 'number') {
        gaps.push({
          stream: row.gapStream,
          from: row.gapFrom,
          to: null,
          ...(typeof row.gapReason === 'string' ? { reason: row.gapReason } : {}),
        });
      } else if (typeof row.gapTo === 'number') {
        // The newest still-open gap on that stream: a close can only ever be
        // about the one that has not been closed, and searching from the end
        // is what keeps a repeated open-close pair from closing the wrong one.
        const open = [...gaps].reverse().find((g) => g.stream === row.gapStream && g.to === null);
        if (open) open.to = row.gapTo;
      }
      // Only when there is one: the field's own doc says it is absent on
      // every meeting that never lost a stream, and a close with no matching
      // open would otherwise leave an empty array claiming otherwise.
      if (gaps.length > 0) existing.gaps = gaps;
    }
    // One line per naming, merged in order: a rename is a later line for
    // the same label, and the last one is what the person meant.
    if (typeof row.speakers === 'object' && row.speakers !== null) {
      existing.speakers = { ...existing.speakers };
      for (const [label, name] of Object.entries(row.speakers as Record<string, unknown>)) {
        if (typeof name === 'string') existing.speakers[label] = name;
        // A guess that turned out to be somebody else.
        else if (name === null) delete existing.speakers[label];
      }
    }
  }
  return [...byId.values()].sort((a, b) => a.startedAt - b.startedAt);
}

/** Take the guesses `name` proves wrong out of `speakers`, and say so in the
 *  form the index line carries: the label, with no name. */
function clearStaleGuesses(
  speakers: Record<string, string>,
  speaker: string,
  name: string,
): Record<string, null> {
  const cleared: Record<string, null> = {};
  for (const label of staleGuesses(speakers, speaker, name)) {
    delete speakers[label];
    cleared[label] = null;
  }
  return cleared;
}

/**
 * Every name a person has given a voice ON THIS DOC, oldest meeting first so
 * the most recent naming wins.
 *
 * WHY THE DOC AND NOT THE MEETING. A label is a fact about an engine session
 * — "A" is handed out afresh — but a VOICE is a fact about the doc: the same
 * two people sit down, the socket drops, the recording is stopped and
 * started, and each of those opens a new session that starts naming from "A"
 * again. Keyed to the meeting, a name given once covered one leg of one
 * conversation and every later leg read as a new, unnamed voice; a doc's
 * notes then carried several labels for one person, most of them nameless.
 * Keyed to the doc, the name a person gave once covers the label wherever it
 * comes back.
 *
 * It is a carry, not a claim about acoustics: nothing here can hear that the
 * new session's "A" is the same throat as the last one's. What makes it the
 * right default is which way the two errors fall — a carried name that is
 * wrong is one a person can see and retype, and an uncarried name is a
 * transcript nobody can trace at all.
 */
export function docSpeakerNames(dataDir: string, docId: string): Record<string, string> {
  const names: Record<string, string> = {};
  // The index in WRITE order rather than meeting order: a naming is a
  // gesture with an instant, and the last one a person made is what they
  // meant — including a rename addressed to a meeting that has already
  // ended, which meeting order would let an older line overwrite.
  for (const row of readJsonl(meetingIndexPath(dataDir, docId))) {
    if (typeof row.speakers !== 'object' || row.speakers === null) continue;
    // Found in what that one session heard, so it says nothing about who
    // the next session's "A" is.
    if (row.namedBy === 'notes') continue;
    for (const [label, name] of Object.entries(row.speakers as Record<string, unknown>)) {
      if (typeof name === 'string') names[label] = name;
    }
  }
  return names;
}

/** One meeting's settled turns, in the order they settled. */
export function readTranscript(
  dataDir: string,
  docId: string,
  meetingId: string,
): TranscriptTurn[] {
  const turns: TranscriptTurn[] = [];
  const byTurn = new Map<number, TranscriptTurn>();
  for (const row of readJsonl(meetingTranscriptPath(dataDir, docId, meetingId))) {
    if (typeof row.turn !== 'number') continue;
    const speaker = typeof row.speaker === 'string' ? row.speaker : undefined;
    if (typeof row.text === 'string') {
      const turn: TranscriptTurn = {
        turn: row.turn,
        text: row.text,
        ts: typeof row.ts === 'number' ? row.ts : 0,
        ...(speaker !== undefined ? { speaker } : {}),
      };
      // A second line WITH words for a turn already written is a REVISION of
      // the words, not a second turn — the bot path's providers settle a turn
      // twice, rough then punctuated, and only the last one should be read.
      // Replaced in place rather than appended, because a turn settled where
      // it settled; correcting the words does not move it in the meeting.
      const priorText = byTurn.get(row.turn);
      const at = priorText ? turns.indexOf(priorText) : -1;
      if (at >= 0) turns[at] = turn;
      else turns.push(turn);
      byTurn.set(row.turn, turn);
      continue;
    }
    // A line with a turn and a label but no words is a relabel of a turn
    // already written — the append-only form of "we now think it was B",
    // or of "we no longer think it was anyone" when the label is null.
    // Anything else in the field is malformed and changes nothing.
    const known = byTurn.get(row.turn);
    if (!known) continue;
    if (speaker !== undefined) {
      known.speaker = speaker;
    } else if (row.speaker === null) {
      // Replaced, not patched: an absent `speaker` is what "nobody" reads as
      // for a turn that never had one, and the two must not differ.
      const cleared: TranscriptTurn = { turn: known.turn, text: known.text, ts: known.ts };
      const at = turns.indexOf(known);
      if (at >= 0) turns[at] = cleared;
      byTurn.set(row.turn, cleared);
    }
  }
  return turns;
}

/** The handle the relay holds for as long as a meeting is live. */
export interface ActiveMeeting {
  readonly meetingId: string;
  readonly docId: string;
  readonly startedAt: number;
  /**
   * The first turn number this LEG of the meeting may use.
   *
   * Zero for every meeting that starts fresh. A resumed meeting opens a new
   * engine session, and an engine numbers its turns from zero — so without an
   * offset the resumed leg's first turn would name the turn the meeting
   * opened with, and the append-only transcript reads a second line for a
   * turn as a REVISION of it. The relay adds this to every turn id the engine
   * hands it, which is what makes the numbering continue across the outage
   * instead of starting again on top of the words already recorded.
   */
  readonly turnBase: number;
  /**
   * Audio received for this meeting so far, in milliseconds: what earlier legs
   * recorded plus what this leg has. Counted whatever the project keeps,
   * because how long a meeting was heard is metadata, not content.
   */
  capturedMs(): number;
  /**
   * Append a settled turn. Repeats of a turn already written are ignored —
   * except a repeat with a DIFFERENT speaker label, which appends a relabel
   * line (the engine's end-of-session pass changing its mind).
   */
  recordTurn(turn: number, text: string, speaker?: string): void;
  /**
   * Every name this meeting knows for a voice: the ones given during it, and
   * the ones carried in from earlier meetings on the same doc.
   *
   * Read at start by everything that renders a voice — the `ready` frame the
   * strip fills its cast from, and the notes session that writes the name
   * into a bullet — so a leg that opens after a drop or a stop names the room
   * the way the last leg did. See {@link docSpeakerNames}.
   */
  readonly speakerNames: Readonly<Record<string, string>>;
  /** "Label `speaker` is `name`" — appended to the index, last word wins. */
  nameSpeaker(speaker: string, name: string, by?: 'notes'): void;
  /**
   * "This capture stopped delivering", and later "it is back".
   *
   * Idempotent in both directions: a second `lost` for a stream already down
   * opens no second gap, and a `restored` for a stream that was never down
   * writes nothing. The browser sends these off a track's own events, and an
   * event that fires twice must not put two holes in a record that cannot be
   * edited afterwards.
   */
  recordGap(stream: string, state: 'lost' | 'restored', reason?: string, at?: number): void;
  /**
   * Tee one audio frame to this meeting's retained audio, exactly as it
   * arrived. `stream` separates sources that carry more than one (a bot's
   * per-participant tracks); the microphone is the one stream `mic`.
   */
  recordAudio(chunk: Uint8Array, stream?: string): void;
  /**
   * End the meeting. Idempotent; returns the folded record either way.
   *
   * `reason` is set only when the SERVER ended it rather than a person, and
   * is written into the index line so the record says why.
   *
   * `endedAt` is the instant the meeting actually stopped being heard, for a
   * caller that knows one the clock no longer does — a socket that closed
   * before the engine and the notes were flushed. Everything after that
   * instant is teardown, and a reconnect measuring its outage from the stamp
   * would claim those seconds were recorded. Defaults to now.
   */
  stop(reason?: MeetingStopReason, endedAt?: number): MeetingRecord;
}

/**
 * The captures a resumed meeting was carrying, for the gap its outage leaves.
 *
 * A bot meeting has no audio streams on this server at all — Recall runs the
 * engine on its own side and sends words — and it never reaches `resume`
 * either, since a bot's socket is a delivery route rather than the meeting.
 * Answering with nothing rather than inventing a `bot` stream is what keeps
 * that true if it ever does.
 */
export function gapStreamsFor(source: MeetingSource): readonly string[] {
  return source === 'bot' ? [] : streamsForSource(source);
}

/**
 * Write the outage a reconnect crossed, as a closed gap on every stream.
 *
 * WHY THE SERVER AND NOT THE BROWSER. A gap used to be written only when the
 * browser reported one of its own captures dying or muting — which is a fact
 * only the browser holds — so the one outage nobody reported was the one where
 * the browser could not reach the server at all. A meeting that dropped its
 * socket five times therefore read back as complete while half a minute of
 * talk was never heard. The two ends of that outage are the two facts this
 * server keeps by itself: the leg it stopped, and the leg that picked the
 * meeting up.
 *
 * Two append-only lines per stream, opened by one and closed by the other,
 * exactly as `recordGap` writes them — a gap is not a new kind of row here.
 *
 * EXCEPT on a stream that was already down. A capture the browser reported
 * dying before the socket went has an open gap of its own, and the outage
 * lost nothing there that gap does not already claim. Written anyway, the two
 * overlap: the companion says "the Mac's audio stopped and never came back"
 * in one block and "the Mac's audio stopped for 30s" in the next, about the
 * same silence.
 */
function appendReconnectGap(
  dataDir: string,
  docId: string,
  meetingId: string,
  outage: {
    droppedAt?: number;
    resumedAt: number;
    heldMs?: number;
    source: MeetingSource;
    /** Streams whose own gap was still open when the socket went. */
    alreadyDown?: readonly string[];
  },
): void {
  const { droppedAt, resumedAt } = outage;
  // No end on the previous leg is a meeting nothing stopped — a server that
  // died mid-recording. There is no instant to measure from, and guessing one
  // would put a length on a hole nobody can bound.
  if (typeof droppedAt !== 'number' || resumedAt <= droppedAt) return;
  // The hold covers the END of the outage: the browser keeps the most recent
  // few seconds and replays them, so what was lost is everything BEFORE that.
  const held = Math.max(0, Math.min(outage.heldMs ?? 0, resumedAt - droppedAt));
  const lostUntil = resumedAt - held;
  // Nothing was lost. A zero-length gap would read in the raw companion as
  // "the microphone stopped for 0s", which is a hole a reader goes looking
  // for and will not find.
  if (lostUntil <= droppedAt) return;
  const path = meetingIndexPath(dataDir, docId);
  const alreadyDown = new Set(outage.alreadyDown ?? []);
  for (const stream of gapStreamsFor(outage.source)) {
    if (alreadyDown.has(stream)) continue;
    appendLine(path, {
      meetingId,
      gapStream: stream,
      gapFrom: droppedAt,
      // The word `formatGapBullet` will read, and the word that tells this
      // gap apart from a capture the browser reported dying.
      gapReason: RECONNECT_GAP_REASON,
    });
    appendLine(path, { meetingId, gapStream: stream, gapTo: lostUntil });
  }
}

/**
 * One live meeting per doc, and the files behind it.
 *
 * The store owns the "one at a time" rule rather than the socket layer,
 * because the fact a second socket needs to know — is this doc already
 * recording — is the same fact the transcript files are named after. Two
 * owners of it would be two answers.
 */
export class MeetingStore {
  private readonly live = tracked('meetings.live', new Map<string, ActiveMeeting>());
  /** See the `now` option. */
  readonly clock: () => number;
  private readonly docInfo: DocInfoResolver;
  private readonly retentionOf: (docId: string) => MeetingRetention;
  private readonly onNamed: (docId: string, speakers: Record<string, string>) => void;

  /**
   * `docInfo` is how the raw companion learns the doc's bound path and
   * title — resolved at meeting start and stop, never cached, so a doc that
   * moved between two meetings is tied to where it is now. Absent (a test,
   * a bare store) the companion is named after the doc id.
   *
   * `retention` is the PROJECT's choice, asked once per meeting at start, and
   * it decides what this store writes rather than what it later removes.
   * Absent, every meeting keeps everything, which is what this store did
   * before a project could say otherwise.
   */
  constructor(
    private readonly dataDir: string,
    opts: {
      docInfo?: DocInfoResolver;
      retention?: (docId: string) => MeetingRetention;
      /** The clock a meeting's start, resume, gaps and end are stamped on.
       *  A seam so a test can walk a meeting through minutes. */
      now?: () => number;
      /** A voice got a name, whoever gave it: every way to name one ends in
       *  this store, so this is where open pages are told. */
      onNamed?: (docId: string, speakers: Record<string, string>) => void;
    } = {},
  ) {
    this.clock = opts.now ?? Date.now;
    this.docInfo = opts.docInfo ?? (() => undefined);
    this.retentionOf = opts.retention ?? (() => DEFAULT_MEETING_RETENTION);
    this.onNamed = opts.onNamed ?? (() => {});
  }

  /**
   * What this doc's project keeps, never throwing.
   *
   * A resolver that fails must not stop a meeting from starting, and the
   * fallback is the permissive default for the reason the default gives: a
   * lookup failure is not a project asking to lose its transcript.
   */
  private retentionFor(docId: string): MeetingRetention {
    try {
      return this.retentionOf(docId);
    } catch (err) {
      console.error(`[meeting] retention for ${docId} failed; keeping everything:`, err);
      return DEFAULT_MEETING_RETENTION;
    }
  }

  /** The doc's path and title as best the server knows, never throwing. */
  private infoFor(docId: string) {
    try {
      return this.docInfo(docId);
    } catch (err) {
      console.error(`[meeting] doc info for ${docId} failed; raw transcript named by id:`, err);
      return undefined;
    }
  }

  /** The meeting currently recording this doc, if any. */
  active(docId: string): ActiveMeeting | undefined {
    return this.live.get(docId);
  }

  /** How many meetings are recording now, on every doc. */
  get recordingCount(): number {
    return this.live.size;
  }

  /**
   * Begin recording. Returns null when the doc is already recording — the
   * `already_recording` case the wire contract names, expressed as the
   * absence of a meeting rather than a thrown error, because the caller's
   * answer to it is a message to the client and not a failure.
   */
  start(args: {
    docId: string;
    engine: string;
    sampleRate: number;
    mode: CaptureMode;
    /** How the audio arrives. Absent is the microphone. */
    source?: MeetingSource;
    /** Who is on the socket, when the client said. */
    participant?: string;
    now?: number;
  }): ActiveMeeting | null {
    const { docId } = args;
    if (this.live.has(docId)) return null;
    const startedAt = args.now ?? this.clock();
    const dataDir = this.dataDir;
    const source: MeetingSource = args.source ?? 'mic';
    // This recording's ordinal on the doc: the `## Segment N` it will be
    // written under and the number its audio files carry. Counted before
    // this meeting's own index line lands.
    const held = listMeetings(dataDir, docId);
    const segment = held.length + 1;
    // Two meetings on one doc cannot overlap, but they CAN be a millisecond
    // apart — stop, then start again — and the id is derived from that
    // millisecond. Without this the second meeting APPENDS to the first
    // one's transcript, which reads as one long meeting and is not something
    // an append-only file can be talked out of afterwards.
    //
    // The INDEX is asked as well as the transcript file, because a project
    // that keeps no transcripts writes no file for the second meeting to
    // collide with — and two index lines under one id fold into one meeting,
    // which loses the earlier one entirely.
    const taken = new Set(held.map((m) => m.meetingId));
    let meetingId = meetingIdFor(docId, startedAt);
    let transcriptPath = meetingTranscriptPath(dataDir, docId, meetingId);
    for (let n = 2; taken.has(meetingId) || existsSync(transcriptPath); n++) {
      meetingId = `${meetingIdFor(docId, startedAt)}-${n}`;
      transcriptPath = meetingTranscriptPath(dataDir, docId, meetingId);
    }
    const retention = this.retentionFor(docId);
    appendLine(meetingIndexPath(dataDir, docId), {
      meetingId,
      docId,
      startedAt,
      engine: args.engine,
      sampleRate: args.sampleRate,
      mode: args.mode,
      segment,
      source,
      ...(args.participant !== undefined ? { participant: args.participant } : {}),
      retention,
    });
    // Create the file at start so a meeting nobody spoke in still reads back
    // as an empty transcript rather than a missing one — unless the project
    // keeps no transcript, in which case an empty file would be this server
    // creating the very artifact it was told not to.
    if (meetingRetentionKeeps(retention, 'transcript')) {
      mkdirSync(dirname(transcriptPath), { recursive: true });
      appendFileSync(transcriptPath, '');
    }
    // Somebody is listening now, so the filing stops saying nobody was. Only
    // for a doc already filed as a meeting, and never at the cost of the
    // recording: a filing index that cannot be written is a worse record, not
    // a reason to refuse the conversation.
    try {
      noteMeetingProvider(dataDir, docId, args.engine);
    } catch (err) {
      console.error(`[meeting] could not name the provider for ${docId}:`, err);
    }
    return this.open({
      docId,
      meetingId,
      startedAt,
      segment,
      engine: args.engine,
      sampleRate: args.sampleRate,
      mode: args.mode,
      source,
      ...(args.participant !== undefined ? { participant: args.participant } : {}),
      seed: [],
      retention,
    });
  }

  /**
   * Pick a meeting back up: the SAME recording, after its socket dropped.
   *
   * The words either side of a dropped connection are one conversation, so
   * they belong in one transcript file, under one notes section, with one
   * unbroken run of turn numbers — which is what reusing the id buys, since
   * every file this subsystem writes is named after it and the notes heading
   * memory is keyed by it.
   *
   * Null — never a new meeting — when the id names nothing this doc has held,
   * or when the doc is recording already. The caller decides what to do with
   * that, and what it does is start a fresh meeting and SAY so; a resume that
   * silently became a new recording would split a conversation in two with
   * nothing on screen to explain the second section.
   */
  resume(args: {
    docId: string;
    meetingId: string;
    engine: string;
    sampleRate: number;
    mode: CaptureMode;
    source?: MeetingSource;
    participant?: string;
    now?: number;
    /**
     * How many milliseconds of audio from the END of the outage the browser
     * banked and is about to replay (`AUDIO_HOLD_MS`, `meeting-reconnect.ts`).
     *
     * It shortens the gap this resume writes, and only that. Absent — every
     * client that predates the hold, and every resume nothing was held for —
     * means the whole outage was lost, which is what the record said before
     * a hold existed and is the safe direction: a gap claimed over audio that
     * WAS recorded reads as a hole a reader will go looking for, and a gap
     * missing over audio that was not is a record that lies about being
     * complete.
     */
    heldMs?: number;
  }): ActiveMeeting | null {
    const { docId, meetingId } = args;
    if (this.live.has(docId)) return null;
    const dataDir = this.dataDir;
    const records = listMeetings(dataDir, docId);
    const at = records.findIndex((m) => m.meetingId === meetingId);
    const record = records[at];
    if (!record) return null;
    // The index knowing the id is not enough: the transcript file is what the
    // resumed leg appends to, and a folder somebody moved or a data dir that
    // is not the one that recorded it must read as "gone" rather than as an
    // empty meeting that quietly loses its first half.
    if (!existsSync(meetingTranscriptPath(dataDir, docId, meetingId))) return null;
    const resumedAt = args.now ?? this.clock();
    // Append-only, like every other fact here: the meeting is recording
    // again, which `listMeetings` reads as undoing the end its last stop
    // wrote. Nothing already on disk is touched.
    appendLine(meetingIndexPath(dataDir, docId), { meetingId, resumedAt });
    // BEFORE `open()`, because `open` seeds its map of still-down captures by
    // folding the index: the pair below has to be on disk by then, or the
    // reconnect's own gap is invisible to the seeding and a capture that was
    // genuinely down before the drop can have its gap closed by the wrong
    // line.
    appendReconnectGap(dataDir, docId, meetingId, {
      // `null` is a meeting the fold reads as still running — a leg nothing
      // stopped, which is the same "no instant to measure from" as absent.
      ...(typeof record.endedAt === 'number' ? { droppedAt: record.endedAt } : {}),
      resumedAt,
      ...(args.heldMs !== undefined ? { heldMs: args.heldMs } : {}),
      source: args.source ?? record.source ?? 'mic',
      // Folded from this same index a line ago: a gap with no end is a
      // capture that had already stopped when the socket did.
      alreadyDown: (record.gaps ?? []).filter((g) => g.to === null).map((g) => g.stream),
    });
    return this.open({
      docId,
      meetingId,
      // The original start, so the elapsed clock and the record both count
      // the meeting rather than the leg.
      startedAt: record.startedAt,
      // Same segment: the resumed leg's audio appends to the files this
      // recording already opened (`AudioSink` opens with `a`).
      segment: record.segment ?? at + 1,
      engine: args.engine,
      sampleRate: args.sampleRate,
      mode: args.mode,
      source: args.source ?? record.source ?? 'mic',
      ...(args.participant !== undefined ? { participant: args.participant } : {}),
      // What is already written: the turn numbers this leg must start ABOVE,
      // and the dedupe map that keeps a re-settled turn from doubling.
      seed: readTranscript(dataDir, docId, meetingId),
      resumedAt,
      // The choice the meeting STARTED under, not the one the project holds
      // now: half a conversation kept and half not is a record nobody can
      // read, and a resume is the same recording.
      retention: record.retention ?? DEFAULT_MEETING_RETENTION,
    });
  }

  /**
   * The live handle itself, shared by a fresh start and a resume. Everything
   * that differs between them — the id, the ordinal, what is already on disk
   * — is decided by the caller and arrives here settled.
   */
  private open(args: {
    docId: string;
    meetingId: string;
    startedAt: number;
    segment: number;
    engine: string;
    sampleRate: number;
    mode: CaptureMode;
    source: MeetingSource;
    participant?: string;
    /** Turns this meeting already recorded, empty for a fresh one. */
    seed: readonly TranscriptTurn[];
    /** When this leg picked the meeting up; absent on a fresh meeting. */
    resumedAt?: number;
    /** What this meeting's project keeps — decided at start, fixed for its life. */
    retention: MeetingRetention;
  }): ActiveMeeting {
    const { docId, meetingId, startedAt, segment, engine, sampleRate, mode, source } = args;
    const retention = args.retention;
    const keepTranscript = meetingRetentionKeeps(retention, 'transcript');
    const keepAudio = meetingRetentionKeeps(retention, 'audio');
    const participant = args.participant;
    const dataDir = this.dataDir;
    const transcriptPath = meetingTranscriptPath(dataDir, docId, meetingId);
    // The tie back to the doc, written before a word arrives: a folder whose
    // meeting never reaches stop still says which doc it belongs to.
    const info = this.infoFor(docId);
    if (keepTranscript) {
      try {
        ensureMeetingJson(dataDir, docId, info);
      } catch (err) {
        console.error(`[meeting] meeting.json for ${docId} not written:`, err);
      }
    }
    /** One open audio file per stream, opened on the first frame of each. */
    const sinks = new Map<string, AudioSink>();
    /** Turn → the words and label it was last written with. */
    const written = new Map<number, { text: string; speaker: string | undefined }>();
    for (const turn of args.seed)
      written.set(turn.turn, { text: turn.text, speaker: turn.speaker });
    // Above everything already recorded, never on top of it — see `turnBase`.
    const turnBase = args.seed.reduce((top, t) => Math.max(top, t.turn + 1), 0);
    /** Names given in THIS meeting, which is what its own record carries. */
    const speakers: Record<string, string> = {};
    for (const [label, name] of Object.entries(
      listMeetings(dataDir, docId).find((m) => m.meetingId === meetingId)?.speakers ?? {},
    )) {
      speakers[label] = name;
    }
    /**
     * Names this doc's earlier meetings gave, for labels this one has not
     * been told about. Written into this meeting's own record the first time
     * such a voice actually speaks (see `recordTurn`), never at start: a
     * record that listed the doc's whole cast would claim speakers this
     * meeting never heard, and the cast is read back off exactly that field.
     */
    const carried = docSpeakerNames(dataDir, docId);
    /**
     * Streams currently down, and when each went — the open half of a gap.
     *
     * SEEDED FROM THE INDEX, not started empty, because a resumed meeting is
     * the same recording: a capture that died before the socket dropped is
     * still dead, and the client re-announces it on the new socket. An empty
     * map would read that as a new loss and open a SECOND gap over the one
     * already open, which the fold would then never close.
     */
    const openGaps = new Map<string, number>();
    for (const gap of listMeetings(dataDir, docId).find((m) => m.meetingId === meetingId)?.gaps ??
      []) {
      if (gap.to === null) openGaps.set(gap.stream, gap.from);
    }
    /** Bytes this leg received, per stream; the leg's audio is the largest. */
    const legBytes = new Map<string, number>();
    const priorAudioMs =
      listMeetings(dataDir, docId).find((m) => m.meetingId === meetingId)?.audioMs ?? 0;
    const legAudioMs = (): number => {
      const most = Math.max(0, ...legBytes.values());
      return sampleRate > 0 ? Math.round((most / (sampleRate * 2)) * 1000) : 0;
    };
    let stopped = false;
    const live = this.live;
    const store = this;

    const meeting: ActiveMeeting = {
      meetingId,
      docId,
      startedAt,
      turnBase,
      capturedMs: () => priorAudioMs + legAudioMs(),
      get speakerNames(): Readonly<Record<string, string>> {
        // Carried first, so a name given IN this meeting wins over the one it
        // arrived with — the person is correcting the carry.
        return { ...carried, ...speakers };
      },
      recordTurn(turn: number, text: string, speaker?: string): void {
        if (stopped) return;
        // A voice an earlier meeting on this doc named has just spoken here,
        // so this meeting's record says what it is called — one line, the
        // first time, in the same append-only form a person's naming takes.
        // Written whatever the project keeps: it is a fact about the meeting
        // rather than a record of what was said in it.
        if (speaker !== undefined && !(speaker in speakers) && carried[speaker] !== undefined) {
          const name = carried[speaker] as string;
          speakers[speaker] = name;
          appendLine(meetingIndexPath(dataDir, docId), {
            meetingId,
            speakers: { [speaker]: name },
          });
        }
        // Counted either way — `turns` is how long the meeting was, which the
        // project did not ask to forget — but written only when the project
        // keeps the words. The composer still sees every turn: it is handed
        // them by the relay, not read back off this file.
        if (!keepTranscript) {
          written.set(turn, { text, speaker });
          return;
        }
        const prior = written.get(turn);
        // An engine that settles the same turn twice with the same words and
        // the same label would otherwise double it in the record, and
        // appending is not something we can take back.
        if (prior && prior.text === text && prior.speaker === speaker) return;
        written.set(turn, { text, speaker });
        if (prior && prior.text === text) {
          // Explicit `null`, never an absent field: a relabel line says what
          // the label IS now, and the revision pass can take one away as
          // well as change it. Absent would read as "this line says nothing
          // about the speaker" and leave a label the strip already dropped.
          appendLine(transcriptPath, { turn, speaker: speaker ?? null, ts: Date.now() });
          return;
        }
        // Either the turn is new, or its WORDS were revised. The bot path
        // settles a turn twice — rough, then punctuated by `format_turns` —
        // and without this the durable record would keep the rough one
        // forever while the notes composer worked from the good one. A line
        // with words for a turn already written replaces it on read.
        appendLine(transcriptPath, {
          turn,
          text,
          ...(speaker !== undefined ? { speaker } : {}),
          ts: Date.now(),
        });
      },
      nameSpeaker(speaker: string, name: string, by?: 'notes'): void {
        if (stopped) return;
        // NORMALISED ON THE WAY IN. A client that sends a display name — the
        // group suffix still on it, or the placeholder it was seeded with —
        // is naming nothing, and writing that down is what put
        // "Room Speaker C" in a record as somebody's name.
        const given = normalizeSpeakerName(name);
        if (given === undefined) return;
        const cleared = clearStaleGuesses(speakers, speaker, given);
        speakers[speaker] = given;
        appendLine(meetingIndexPath(dataDir, docId), {
          meetingId,
          speakers: { [speaker]: given, ...cleared },
          ...(by ? { namedBy: by } : {}),
        });
        store.onNamed(docId, { ...meeting.speakerNames });
      },
      recordGap(stream: string, state: 'lost' | 'restored', reason?: string, at?: number): void {
        if (stopped) return;
        const ts = at ?? store.clock();
        if (state === 'lost') {
          // Already down: the track fired twice, or a reopen failed and the
          // client said so again. The gap that is open is still the gap.
          if (openGaps.has(stream)) return;
          openGaps.set(stream, ts);
          appendLine(meetingIndexPath(dataDir, docId), {
            meetingId,
            gapStream: stream,
            gapFrom: ts,
            ...(reason !== undefined ? { gapReason: reason } : {}),
          });
          return;
        }
        if (!openGaps.has(stream)) return;
        openGaps.delete(stream);
        appendLine(meetingIndexPath(dataDir, docId), { meetingId, gapStream: stream, gapTo: ts });
      },
      recordAudio(chunk: Uint8Array, stream = 'mic'): void {
        if (stopped || chunk.byteLength === 0) return;
        legBytes.set(stream, (legBytes.get(stream) ?? 0) + chunk.byteLength);
        if (!keepAudio) return;
        let sink = sinks.get(stream);
        if (!sink) {
          sink = new AudioSink(
            join(meetingDirPath(dataDir, docId), segmentAudioFileName(segment, stream)),
            stream,
            sampleRate,
          );
          sinks.set(stream, sink);
        }
        sink.write(chunk);
      },
      stop(reason?: MeetingStopReason, endedAt?: number): MeetingRecord {
        const record: MeetingRecord = {
          meetingId,
          docId,
          startedAt,
          endedAt: endedAt ?? store.clock(),
          engine,
          sampleRate,
          mode,
          turns: written.size,
          ...(priorAudioMs + legAudioMs() > 0 ? { audioMs: priorAudioMs + legAudioMs() } : {}),
          ...(reason !== undefined ? { endedBy: reason } : {}),
          ...(Object.keys(speakers).length > 0 ? { speakers: { ...speakers } } : {}),
          segment,
          source,
          retention,
          ...(participant !== undefined ? { participant } : {}),
          // Read back off the index rather than kept in a second place: the
          // lines this leg appended and the ones an earlier leg appended are
          // one meeting's gaps, and only the fold sees both.
          ...(() => {
            const gaps = listMeetings(dataDir, docId).find((m) => m.meetingId === meetingId)?.gaps;
            return gaps && gaps.length > 0 ? { gaps } : {};
          })(),
        };
        if (stopped) return record;
        stopped = true;
        live.delete(docId);
        appendLine(meetingIndexPath(dataDir, docId), {
          meetingId,
          endedAt: record.endedAt,
          turns: written.size,
          // This leg's audio only; the fold sums the legs.
          ...(legAudioMs() > 0 ? { audioMs: legAudioMs() } : {}),
          ...(reason !== undefined ? { endedBy: reason } : {}),
        });
        // The audio files close first so their byte counts are final, then
        // the raw companion gets this meeting's segment (and any earlier one
        // still missing). Neither can fail the stop: the JSONL above is the
        // record; this is the copy a person reads.
        const audio: MeetingJsonAudio[] = [];
        for (const sink of sinks.values()) {
          const entry = sink.close();
          if (entry) audio.push(entry);
        }
        sinks.clear();
        // The companion is the transcript a person reads, so it follows the
        // transcript's own rule: a project keeping no words gets no file of
        // them in either shape.
        try {
          if (keepTranscript)
            flushRawSegments({
              dataDir,
              docId,
              info: store.infoFor(docId),
              liveMeetingIds: new Set([...live.values()].map((m) => m.meetingId)),
              ended: {
                meetingId,
                audio,
                // A resumed leg's words would otherwise never reach the raw
                // companion: the segment for this meeting id may already be in
                // `meeting.json` from the leg that ran before the restart, and
                // a written segment is skipped. Told where this leg started,
                // the flush appends the continuation instead of nothing.
                ...(args.resumedAt !== undefined
                  ? { resumedFrom: turnBase, resumedAt: args.resumedAt }
                  : {}),
              },
            });
        } catch (err) {
          console.error(`[meeting] raw transcript for ${docId} not written:`, err);
        }
        return record;
      },
    };
    this.live.set(docId, meeting);
    return meeting;
  }

  /** A meeting's coverage figures into its `meeting.json` entry. */
  recordCoverage(docId: string, meetingId: string, coverage: CoverageSummary): void {
    writeCoverageJson(this.dataDir, docId, meetingId, coverage);
  }

  /** Every meeting this doc has held. */
  list(docId: string): MeetingRecord[] {
    return listMeetings(this.dataDir, docId);
  }

  /**
   * "Label `speaker` is `name`", said AFTER the meeting ended.
   *
   * The live handle closes its name map at stop — deliberately, alongside the
   * transcript — but a person renames voices from the device they recorded
   * on, and that device often reaches the names only once the meeting is
   * over. This is the one verb that reopens the map, and only the map: the
   * same append-only index line a live rename writes, validated against what
   * the meeting actually carried, and never a rewrite of a transcript line.
   *
   * Refused while the meeting is live ('recording'): a running rename must
   * also rewrite the notes composer's memory of what it wrote, which only the
   * live session can do — recording the name here would watch the next tick
   * reintroduce the placeholder. The route hands that case to the relay
   * holding the meeting (`nameSpeakerLive`).
   */
  nameSpeakerLater(args: {
    docId: string;
    meetingId: string;
    speaker: string;
    name: string;
  }):
    | { ok: true; priorNames: Record<string, string>; speakers: Record<string, string> }
    | { ok: false; reason: 'unknown_meeting' | 'recording' | 'unknown_speaker' | 'not_a_name' } {
    const { docId, meetingId, speaker, name } = args;
    const record = this.list(docId).find((m) => m.meetingId === meetingId);
    if (!record) return { ok: false, reason: 'unknown_meeting' };
    const given = normalizeSpeakerName(name);
    if (given === undefined) return { ok: false, reason: 'not_a_name' };
    const priorNames = { ...(record.speakers ?? {}) };
    // A name attaches to a voice the meeting HAD: one that spoke, or one that
    // was named live before it ever did. Anything else is a typo becoming a
    // durable attribution.
    const carried =
      speaker in priorNames || this.transcript(docId, meetingId).some((t) => t.speaker === speaker);
    if (!carried) return { ok: false, reason: 'unknown_speaker' };
    // Validated BEFORE the live check, so the caller that hands a live
    // rename to the session holding the meeting hands it only a real one.
    if (this.active(docId)?.meetingId === meetingId) return { ok: false, reason: 'recording' };
    const speakers = { ...priorNames, [speaker]: given };
    const cleared = clearStaleGuesses(speakers, speaker, given);
    appendLine(meetingIndexPath(this.dataDir, docId), {
      meetingId,
      speakers: { [speaker]: given, ...cleared },
    });
    // What the page recording here shows is its own meeting's names.
    this.onNamed(docId, { ...(this.active(docId)?.speakerNames ?? speakers) });
    return { ok: true, priorNames, speakers };
  }

  /** One meeting's settled turns. */
  transcript(docId: string, meetingId: string): TranscriptTurn[] {
    return readTranscript(this.dataDir, docId, meetingId);
  }

  /** End every live meeting — server shutdown, so no doc is left recording. */
  stopAll(): void {
    for (const meeting of [...this.live.values()]) meeting.stop();
  }
}
