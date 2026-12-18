/**
 * The `/audio/<docId>` socket, kept out of `server.ts` the way `yjs-protocol`
 * keeps the editing socket out of it.
 *
 * NOT `packages/workspaces-app/src/meeting-protocol.ts`. That file is the other
 * end of this same socket — the strip's frame parsers and its transcript fold,
 * with no lifecycle in them. Two files, one name, in two packages: this one
 * sends what that one reads.
 *
 * The wire contract itself lives in `@claude-workspaces/core/meeting.ts`, shared with
 * the browser that opens the microphone. What lives here is the half a server
 * has to get right: the socket IS the meeting's lifecycle, so every way this
 * connection can end has to end the meeting exactly once — a clean `stop`, a
 * tab closing, a network drop mid-sentence.
 *
 * NOTHING WORD-RATE GOES OVER SSE. Transcript frames ride back down this same
 * socket; only `meeting.started` and `meeting.stopped` are broadcast to the
 * doc's channel, where other viewers learn that recording is live. The SSE
 * bus keeps 200 events per channel for reconnect replay, and a conversation
 * emits that many words in about a minute — broadcasting partials would
 * evict every real doc event from the buffer for the length of a meeting.
 *
 * STAGE TIMING IS OFF UNLESS THE CLIENT ASKS, BUT THE LEDGER IS NOT. A
 * `start` frame carrying `timing: true` (the strip's `?timing=1`) is what
 * attaches a block of timestamps to each transcript frame; without it the
 * wire is byte-for-byte what it was, which is the property that matters to a
 * client. The ledger BEHIND that block is now kept for every meeting,
 * because a second reader wants it and is not an opt-in: the notes pipeline
 * resolves a word's audio offset back to the instant it was SPOKEN, which is
 * where the wait a person feels starts, and a latency number that only exists
 * on instrumented meetings cannot be a claim about ordinary ones. It is four
 * numbers a chunk in a bounded ring, in memory, never serialized. Nothing in
 * either is content — see `meeting-timing.ts`.
 */

import {
  AudioChunkLedger,
  type CaptureMode,
  type MeetingCaptureSource,
  type MeetingCoverageLive,
  type MeetingServerMessage,
  type MeetingStopReason,
  type MeetingStreamId,
  type MeetingTimingMark,
  type NotesMethod,
  type User,
  detectsSpeakers,
  notesMethodLabel,
  parseMeetingClientMessage,
  pickLiveTuning,
  sanitizeTuning,
  speakerSureName,
  streamsForSource,
  untagAudioFrame,
} from '@claude-workspaces/core';
import { coverageOfRecord, stampMeetingCoverage } from './meeting-coverage-stamp.ts';
import { MeetingCoverageWatch } from './meeting-coverage-watch.ts';
import {
  type MeetingNotesDeps,
  type MeetingNotesSession,
  beginNotesSession,
} from './meeting-notes.ts';
import { type MeetingRoom, engineOptionsFor } from './meeting-room.ts';
import { SILENCE_TIMEOUT_MS } from './meeting-silence.ts';
import { labelElsewhere } from './meeting-speaker-rename.ts';
import { type MeetingStreamSet, openMeetingStreamSet } from './meeting-stream-set.ts';
import { TAKEN_OVER_MESSAGE, TAKEOVER_CLOSE_CODE, samePerson } from './meeting-takeover.ts';
import type { ActiveMeeting, MeetingStore } from './meetings.ts';
import { raceDeadline } from './race-deadline.ts';
import type { MeetingEars } from './spoken-reply/meeting-ears.ts';
import type { TranscriptionEngine } from './transcribe.ts';

/** The slice of a Bun `ServerWebSocket` this module needs. */
export interface MeetingClient {
  readonly data: {
    docId: string;
    /**
     * This socket may not START a meeting.
     *
     * Set at the upgrade when `CW_REQUIRE_SIGNIN_TO_WRITE` is on and the
     * browser opening it has proven nobody (server.ts), the same decision
     * and the same carry as `WsCtx.readOnly` on the editing socket. Absent
     * — every socket that predates the flag, and every socket while it is
     * off — means fully writable, so nothing had to be touched to keep
     * meaning what it meant.
     *
     * Enforced on `start` below rather than at the handshake, because the
     * refusal has to be something the strip can render: a websocket that is
     * refused an upgrade reaches the page as a bare error event with no body.
     */
    readOnly?: boolean;
    /**
     * The person this socket's upgrade PROVED, or nothing. What lets the same
     * person take their own meeting back from an older socket; see
     * `meeting-takeover.ts`. Never read from a frame.
     */
    author?: User | null;
  };
  send(payload: string): void;
  /** Close this socket from the server's side — a takeover. */
  close?(code?: number, reason?: string): void;
}

export interface MeetingRelayDeps {
  store: MeetingStore;
  /**
   * Every engine this server can open, in preference order: the FIRST is
   * what a `start` naming no engine gets, so existing clients keep getting
   * exactly what they got. Empty is the configured-off state, not an error.
   * See `transcribe.ts`.
   */
  engines: readonly TranscriptionEngine[];
  /**
   * Pause-driven notes. Same no-default seam as the engine — null means no
   * meeting composes notes, and nothing constructed here can reach an LLM.
   * See `meeting-notes.ts`.
   */
  notes: MeetingNotesDeps | null;
  /** What the board and the calendar say about who is in the room. */
  room?: MeetingRoom;
  /** Lifecycle facts only — never a transcript frame. */
  broadcast: (docId: string, payload: { event: string } & Record<string, unknown>) => void;
  /**
   * How the silence deadline is scheduled, returning its own cancel.
   *
   * A seam because the window it runs on is fifteen minutes: a test that
   * waited it out would be the slowest thing in the suite, and one that
   * shortened it would be asserting a timer rather than the rule. Absent —
   * every production build and every test that does not care — is
   * `setTimeout`, unreferenced so a meeting's pending deadline can never be
   * the thing holding a shutting-down process open.
   */
  schedule?: (ms: number, fn: () => void) => () => void;
  /**
   * The wall clock the silence deadline measures elapsed time against.
   *
   * Separate from `schedule` because the deadline has to SURVIVE a
   * reconnect: a meeting resumed on a new socket is the same recording, so
   * what is left of its window is a subtraction, and a subtraction needs a
   * clock. Absent is `Date.now`.
   */
  now?: () => number;
  /**
   * How long `dispose()` waits for meetings to flush before going anyway.
   *
   * A seam for the same reason `schedule` is one: the production window is
   * five seconds, and the case that proves the drain is BOUNDED has to
   * outlast it. Waited out for real, that single test was the slowest thing
   * in the server suite — over five seconds in every CI run of September, and
   * a fixed wall-clock wait at that, so a loaded runner could only make it
   * worse. Shortening the window shortens BOTH timers it schedules, so the
   * ordering the test asserts is preserved exactly. Absent — every production
   * build — is `DISPOSE_DRAIN_MS`.
   */
  disposeDrainMs?: number;
  /**
   * Record which note-taker this DOC is now using, changed mid-recording.
   *
   * A seam rather than a store because the socket has no business knowing
   * where the record lives, and because the at-rest half of the same choice
   * is an HTTP route that writes through the same function. Absent — a relay
   * built without it, every test that does not care — leaves the frame a
   * no-op and the doc on the method it had.
   *
   * IT ANSWERS WHETHER THE RECORD ACTUALLY MOVED, and the trace line in the
   * notes is written only on `true`. A data dir that is full or read-only
   * makes the write fail; the implementation swallows that, because losing a
   * preference must never fail a tick. But a swallowed failure that still
   * wrote "Note-taker Ledger · Opus — Bryan" into the doc leaves the notes
   * asserting a switch that did not happen, and every later tick still
   * composing with the method the record kept.
   */
  setNotesMethod?: (change: {
    docId: string;
    meetingId?: string;
    method: NotesMethod;
    by?: string;
  }) => boolean;
  /**
   * Where a meeting that went wrong is written down on the server.
   *
   * An engine's `error` used to reach only the browser, so a meeting that
   * ended with no words left nothing in the log to say whether the engine
   * refused, the browser sent no audio, or both. One line per fact, carrying
   * ids, states and counts — never a key and never a word of transcript.
   * Absent is `console.error`.
   */
  log?: (line: string) => void;
  /**
   * The planning voice's ears (`spoken-reply/meeting-ears.ts`): every frame
   * heard goes to it, and the notes composer's copy goes through it, so an
   * answer the voice writes into the plan stays out of the notes. Absent, a
   * meeting is heard by nothing else.
   */
  ears?: MeetingEars;
  /**
   * The meeting's live coverage changed: recording, a gap of over a minute
   * opened or closed, a leg ended (`meeting-coverage-watch.ts`). The server
   * hands it to the lead chat's meeting so every page shows it. Absent, it
   * goes nowhere.
   */
  onCoverage?: (docId: string, coverage: MeetingCoverageLive) => void;
  /**
   * The coverage watch's scheduler. Its own seam rather than `schedule`, so a
   * test counting the silence deadline's timers counts only those. Absent is
   * an unreferenced `setTimeout`.
   */
  coverageSchedule?: (ms: number, fn: () => void) => () => void;
}

/** The endings after which nothing resumes the meeting, so it is stamped now. */
const STAMPED_AT_STOP: ReadonlySet<string> = new Set(['client-stop', 'silence', 'engine-lost']);

function unrefTimeout(ms: number, fn: () => void): () => void {
  const timer = setTimeout(fn, ms);
  (timer as { unref?: () => void }).unref?.();
  return () => clearTimeout(timer);
}

/**
 * `opening` and `ending` are real states rather than booleans because both
 * ends of a meeting are round trips: the engine handshake, and the flush that
 * `close()` waits for. A second stop arriving inside either one must not run
 * the teardown twice.
 */
type ConnState = 'idle' | 'opening' | 'live' | 'ending';

/** How long a shutdown waits for meetings to flush before going anyway. */
export const DISPOSE_DRAIN_MS = 5_000;

interface Conn {
  state: ConnState;
  meeting: ActiveMeeting | null;
  /**
   * Every engine session this meeting is running — one for a microphone,
   * two for a mic + Mac-audio capture. See `meeting-stream-set.ts`.
   */
  streams: MeetingStreamSet | null;
  /** This meeting's notes pipeline, when the server has a composer. */
  notes: MeetingNotesSession | null;
  /**
   * Audio that arrived before the engine session finished opening, exactly as
   * it came off the wire — still carrying its stream byte on a two-stream
   * meeting, because which engine it belongs to is not known until the set is
   * open.
   */
  pending: Uint8Array[];
  /**
   * When each of those buffered chunks arrived, parallel to `pending`, so the
   * hold shows up as its own leg rather than inside the vendor's. `pending`
   * itself is untouched. Filled on EVERY meeting now that the ledger is: the
   * words spoken while the handshake is open are the opening seconds of the
   * meeting, and replaying them at the flush instant would report them as
   * having been said later than they were — which understates the very wait
   * the spoken clock exists to measure.
   */
  pendingRecv: number[];
  /** This connection asked for the stage-timing readout. Set synchronously
   *  from `start`. It is a permission, not a claim that the ledger is
   *  correlatable — that is `ledgerTrusted`. */
  wantsTiming: boolean;
  /**
   * Whether an offset into an engine's stream can still be resolved against
   * this connection's ledgers.
   *
   * False for the shape that breaks the correlation: a connection that
   * dropped a buffered frame, after which the two sides count different
   * audio. It gates BOTH readers — the client's timing block and the notes
   * pipeline's spoken clock — because the arithmetic they share is the thing
   * that stopped being true. Refuse to measure rather than measure wrongly:
   * null is the honest answer, and a number that is wrong by minutes is not.
   *
   * A COMBINED CAPTURE IS NO LONGER ONE OF THOSE SHAPES. It used to be, and
   * that is why every mic + Mac-audio meeting recorded before this change has
   * a null spoken clock on every tick: one ledger counted the bytes of both
   * streams while each engine numbered audio from its own byte zero. The
   * ledgers are now per stream (`ledgers` below), so each one counts exactly
   * the audio its own engine was fed and the origins coincide again.
   */
  ledgerTrusted: boolean;
  /**
   * The engine this connection's meeting runs on, once one is chosen — what
   * a mid-meeting `tune` frame is sanitized against. Null while idle.
   */
  engineName: string | null;
  /**
   * Whether audio frames on this socket carry a stream byte in front of them.
   * True exactly when the capture opened more than one stream; see
   * `tagAudioFrame` in core.
   */
  tagged: boolean;
  /**
   * What was forwarded to each stream's engine and when, once the meeting is
   * live — ONE LEDGER PER STREAM.
   *
   * Per stream and not per meeting because a ledger's whole arithmetic is
   * "the engine counts audio milliseconds from the start of ITS stream, and
   * we count the bytes we forwarded to it". A combined capture opens an
   * engine session per stream, so one shared counter would be the sum of two
   * streams against an offset into one of them — which is the bug this map
   * exists to close. A single-stream meeting has one entry and is byte-for-byte
   * what it always was.
   */
  ledgers: Map<MeetingStreamId, AudioChunkLedger> | null;
  /**
   * A stop that arrived while the handshake was still out, carrying whether
   * the socket is still there to be answered. Held as its own field rather
   * than as a fifth state so the decision survives the await: the state is
   * what the connection IS, this is what it has been asked to become.
   *
   * `closedAt` rides along for the same reason it rides through `stop`: a
   * socket that went mid-handshake stopped being heard then, not when the
   * handshake it was waiting on finally settled. `cause` rides along for the
   * same reason again — dropped here, the `ended` line falls through to its
   * `client-stop` default and names the one ending nobody investigates.
   */
  pendingStop: { reply: boolean; closedAt?: number; cause?: MeetingCloseCause } | null;
  /**
   * Cancels this meeting's silence deadline, or null when none is armed.
   *
   * Armed when the meeting goes live and re-armed by every SETTLED turn, so
   * the window is counted from the start of the recording or from the last
   * words heard — see `meeting-silence.ts`. Held as a canceller rather than a
   * handle because the scheduler is injectable and a fake one has no handle
   * to clear.
   */
  cancelSilence: (() => void) | null;
  /**
   * Audio bytes this connection received for its meeting, counted off the
   * wire whether or not the engine was ready for them. Logged when the
   * meeting ends, because "the browser sent nothing" and "the engine heard
   * nothing" leave the same empty transcript and only this tells them apart.
   */
  heardBytes: number;
  /** This connection's meeting is a resume of one a dropped socket held. */
  resumed: boolean;
  /** A `no_audio` report was already logged for this connection. */
  reportedNoAudio: boolean;
  /**
   * Why this meeting ended, when something OTHER than the transport decided
   * it: the person's `stop` frame, or the server's own silence deadline.
   *
   * Held on the connection rather than passed along because the two events
   * are separated by the close that follows them — a browser sends `stop` and
   * then closes the socket tidily, and a 1000 read on its own would report
   * the person's Stop as a connection that happened to end neatly. Null is
   * the ordinary state, and then the close code is the whole answer.
   */
  endedCause: MeetingCloseCause | null;
}

/**
 * Why a meeting socket closed, in one word for the log.
 *
 * A meeting that ends writes one line, and until now that line said the same
 * thing for a person pressing Stop, a tab closing, and a network that went
 * away mid-sentence. A run of five drops inside one real meeting therefore
 * needed an investigation before the investigation could start: nothing on
 * the server distinguished them, and the only evidence was the shape of the
 * transcript afterwards.
 *
 * These are the reasons the server can actually SEE, which is a smaller set
 * than the reasons there are. It sees the close code the transport reported,
 * and it sees the two endings it was told about directly — the client's
 * `stop` frame and its own silence deadline. It cannot see the Wi-Fi.
 */
export type MeetingCloseCause =
  /** The person pressed Stop: a `stop` frame arrived before the close. */
  | 'client-stop'
  /** The server ended it — fifteen minutes with nothing said. */
  | 'silence'
  /** The same person started or resumed this meeting on a newer socket. */
  | 'taken-over'
  /** The engine closed its session on its own; the meeting could hear nothing. */
  | 'engine-lost'
  | 'clean-close'
  | 'tab-closed'
  | 'protocol-error'
  | 'unsupported'
  | 'no-status'
  /** No close frame at all: the connection went away. THE reconnect case. */
  | 'network-drop'
  | 'policy'
  | 'too-big'
  | 'extension-failed'
  | 'server-error'
  | 'server-restart'
  | 'try-again'
  | 'tls-failed'
  /** The transport reported no code — nothing to classify. */
  | 'unknown'
  | `code-${number}`;

/**
 * The endings that mean the MEETING is over rather than one leg of it.
 *
 * Everything not listed is treated as a drop the browser may reconnect from,
 * which is the safe direction for the one reader of this set: a quality item
 * held a little longer than it needed to be is a delay, and one filed while
 * the person is still in the room is the failure the hold exists to prevent.
 * `meeting-reconnect.ts` gives the window up after two minutes either way.
 */
const MEETING_OVER_CAUSES: ReadonlySet<MeetingCloseCause> = new Set<MeetingCloseCause>([
  // The person pressed Stop.
  'client-stop',
  // The server timed the recording out for silence.
  'silence',
  // The engine went away. The strip ends on the `error` frame that came first,
  // and asks for no resume.
  'engine-lost',
  // The socket closed the way a page leaving closes it.
  'clean-close',
  'tab-closed',
  // A RESTART IS TERMINAL HERE even though the browser does try to resume
  // across one, and the reason is which error is recoverable. The hold is an
  // in-memory timer in a process that is about to exit, so holding through a
  // restart loses the item outright if the resume does not land. Filing early
  // costs at most an item the resumed meeting's own stop then REVISES — one
  // item either way, and the wrong one is recoverable.
  'server-restart',
]);

/** Whether the browser will try to pick this meeting back up. */
export function legIsResumable(cause: MeetingCloseCause | undefined): boolean {
  return cause === undefined ? false : !MEETING_OVER_CAUSES.has(cause);
}

/**
 * RFC 6455's codes, plus 1005/1006 which are never sent on the wire and are
 * synthesised by the receiving end — 1006 being the one this whole diagnosis
 * turns on, since it is what a connection that simply vanished looks like.
 */
const CLOSE_CODE_CAUSES: Readonly<Record<number, MeetingCloseCause>> = {
  1000: 'clean-close',
  1001: 'tab-closed',
  1002: 'protocol-error',
  1003: 'unsupported',
  1005: 'no-status',
  1006: 'network-drop',
  1008: 'policy',
  1009: 'too-big',
  1010: 'extension-failed',
  1011: 'server-error',
  1012: 'server-restart',
  1013: 'try-again',
  1015: 'tls-failed',
};

/**
 * One close code as a word. An unlisted code keeps its number rather than
 * becoming "unknown": a code nobody here has seen before is still a fact, and
 * flattening it would hide exactly the novelty worth reading.
 */
export function meetingCloseCause(code: number | undefined): MeetingCloseCause {
  if (code === undefined) return 'unknown';
  return CLOSE_CODE_CAUSES[code] ?? `code-${code}`;
}

/**
 * The timing block for one engine frame, or nothing at all.
 *
 * Nothing is the common answer and the safe one: no ledger (timing off), an
 * engine that reports no word offsets (the mock), or a word whose chunk has
 * already fallen out of the ledger's window. A frame without a block is a
 * frame the client draws exactly as it always did.
 */
function timingFor(
  ledger: AudioChunkLedger | null,
  audioEndMs: number | undefined,
  engineMs: number | undefined,
): { timing?: MeetingTimingMark } {
  if (!ledger || audioEndMs === undefined || engineMs === undefined) return {};
  const chunk = ledger.chunkAt(audioEndMs);
  if (!chunk) return {};
  return {
    timing: {
      seq: chunk.seq,
      audioEndMs,
      chunkAudioEndMs: chunk.audioEndMs,
      recvMs: chunk.recvMs,
      fwdMs: chunk.fwdMs,
      engineMs,
      // The last thing read before the frame goes out, so the browser's leg
      // starts where ours ends.
      sendMs: Date.now(),
    },
  };
}

/**
 * An engine's error text, made fit for one log line.
 *
 * The vendor writes this text, so it is treated as untrusted: control
 * characters and newlines become spaces (one fact, one line — nothing can
 * forge a second `[meeting]` line), EVERYTHING from the first quote or
 * bracket on is cut (where a vendor would echo a payload, and so where a
 * word of transcript could be — cut rather than parsed, because an escaped
 * quote inside a value is exactly what a parser here would get wrong), any
 * long unbroken token is redacted (the shape of a key), and the rest is
 * bounded. "soniox: invalid audio format" survives all of it.
 */
export function engineErrorForLog(text: string): string {
  const flat = text.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ');
  const cut = flat.search(/["'`{[]/);
  return (cut >= 0 ? `${flat.slice(0, cut)}…` : flat)
    .replace(/[A-Za-z0-9_\-+/=.]{24,}/g, '[redacted]')
    .slice(0, 200);
}

export class MeetingRelay {
  private readonly conns = new WeakMap<MeetingClient, Conn>();
  /**
   * Every started-and-unfinished piece of this relay's own async work.
   *
   * The socket callbacks cannot await — they are Bun websocket handlers —
   * but what they start is durable: `stop()` flushes the engine's turn in
   * progress and then the notes into the doc. On shutdown every socket closes
   * at once and those writes have to land before the docs are flushed, so
   * `dispose()` waits here. A `WeakMap` of connections cannot be enumerated;
   * this can.
   *
   * `start` is tracked as well as `stop`, and not for symmetry: a socket that
   * closes mid-handshake gets a DEFERRED teardown — `stop()` only records
   * `pendingStop` and returns, and the real flush runs inside `start`'s own
   * continuation when the engine finally answers. Tracking only the `stop`
   * would see that connection as already finished and flush the docs out
   * from under it.
   */
  private readonly inFlight = new Set<Promise<void>>();

  /**
   * When each meeting last had evidence of content — its start, or its last
   * settled turn.
   *
   * Keyed by MEETING id rather than held on the connection, because a
   * reconnect is a new connection carrying the same recording, and the whole
   * point of the silence window is that a flaky network cannot hand a room
   * nobody is in another fifteen minutes. Swept in `armSilence`; see the note
   * on `clearSilence` for why nothing deletes from it on purpose.
   */
  private readonly silenceSince = new Map<string, number>();

  /**
   * Which socket holds each doc's meeting, from the claim to the teardown.
   * The connections themselves sit in a WeakMap, so this is the only way a
   * takeover can find the socket it has to close.
   */
  private readonly holders = new Map<string, { ws: MeetingClient; conn: Conn }>();

  /** Whether audio is still arriving, per meeting; see `meeting-coverage-watch.ts`. */
  private readonly coverage: MeetingCoverageWatch;

  constructor(private readonly deps: MeetingRelayDeps) {
    this.coverage = new MeetingCoverageWatch({
      schedule: deps.coverageSchedule ?? unrefTimeout,
      now: () => this.now(),
      emit: (docId, c) => deps.onCoverage?.(docId, c),
      abandoned: (docId, meetingId, droppedAt, withNotes) =>
        this.stampCoverage(docId, meetingId, withNotes, droppedAt),
    });
  }

  private stampCoverage(
    docId: string,
    meetingId: string,
    withNotes: boolean,
    droppedAt?: number,
  ): void {
    stampMeetingCoverage({
      store: this.deps.store,
      notes: withNotes ? this.deps.notes : null,
      docId,
      meetingId,
      ...(droppedAt !== undefined ? { droppedAt } : {}),
      log: (line) => this.log(line),
    });
  }

  /**
   * The notes pipeline this relay was built with, so the BOT relay can share
   * it rather than build a second one from the same options.
   *
   * Sharing is the requirement, not a convenience: the memory of which
   * heading each doc's notes are under is held per doc inside these deps'
   * sink (`NotesHeadingMemory`). Two of them over one doc would each miss the
   * other's section and open one of their own.
   */
  get notesDeps(): MeetingNotesDeps | null {
    return this.deps.notes;
  }

  /**
   * Name a voice on the meeting this relay is recording into `docId` — the
   * same two calls a `name_speaker` frame makes, for a caller that is not on
   * the socket: the notes page, whose rename rides HTTP. False when this
   * relay holds no such meeting, so the caller can try the next one.
   */
  nameSpeakerLive(docId: string, meetingId: string, speaker: string, name: string): boolean {
    const conn = this.holders.get(docId)?.conn;
    if (!conn?.meeting || conn.meeting.meetingId !== meetingId) return false;
    conn.meeting.nameSpeaker(speaker, name);
    conn.notes?.nameSpeaker(speaker, name);
    return true;
  }

  /** Tell the page recording this doc what its voices are called now, so the
   *  lines it posts carry a name given elsewhere. */
  showSpeakers(docId: string, speakers: Record<string, string>): void {
    const holder = this.holders.get(docId);
    if (holder?.conn.meeting) this.send(holder.ws, { type: 'speakers', speakers });
  }

  onOpen(ws: MeetingClient): void {
    this.conns.set(ws, {
      state: 'idle',
      meeting: null,
      streams: null,
      notes: null,
      pending: [],
      pendingRecv: [],
      wantsTiming: false,
      ledgerTrusted: true,
      engineName: null,
      tagged: false,
      ledgers: null,
      pendingStop: null,
      cancelSilence: null,
      heardBytes: 0,
      resumed: false,
      reportedNoAudio: false,
      endedCause: null,
    });
  }

  private log(line: string): void {
    (this.deps.log ?? console.error)(line);
  }

  /** A JSON text frame from the client. */
  onText(ws: MeetingClient, text: string): void {
    const conn = this.conns.get(ws);
    if (!conn) return;
    // Before the parse, so a clock exchange is never charged for our own
    // JSON work — the number it produces is used to price a network leg.
    const serverRecvMs = Date.now();
    const msg = parseMeetingClientMessage(text);
    if (!msg) {
      // Distinct from `unavailable`: the meeting is not refused, this frame
      // was unreadable. The socket stays open either way.
      this.send(ws, { type: 'error', message: 'unreadable frame' });
      return;
    }
    if (msg.type === 'timing_ping') {
      // Answered whatever the meeting is doing, and it changes nothing about
      // it: a client that never asks to be measured never sends one.
      this.send(ws, {
        type: 'timing_pong',
        id: msg.id,
        clientMs: msg.clientMs,
        serverRecvMs,
        serverSendMs: Date.now(),
      });
      return;
    }
    if (msg.type === 'start') {
      // A meeting is a WRITE and a SPEND: it opens a billed engine session
      // and its notes pipeline writes into the doc. So the sign-in decision
      // the upgrade carried is enforced here, before either happens — the
      // socket stays open so the strip can say why, which is the same shape
      // `unavailable` uses.
      if (ws.data.readOnly) {
        this.send(ws, {
          type: 'error',
          message: 'Sign in to record a meeting — recording writes notes into this doc.',
        });
        return;
      }
      // Synchronously, before the handshake is awaited: audio may arrive
      // during it, and those chunks belong in the ledger too.
      conn.wantsTiming = msg.timing === true;
      this.track(
        this.start(
          ws,
          conn,
          msg.sampleRate,
          msg.mode,
          msg.speakers,
          msg.engine,
          msg.tuning,
          msg.participant,
          msg.source,
          // The resume and what it says it carried travel together, because
          // neither means anything without the other: `heldMs` is a claim
          // about an outage, and only a resume has one.
          msg.resume !== undefined
            ? { meetingId: msg.resume, ...(msg.heldMs !== undefined ? { heldMs: msg.heldMs } : {}) }
            : undefined,
          msg.handoff === true,
          msg.notes !== false,
        ),
      );
      return;
    }
    if (msg.type === 'tune') {
      // Advanced Options changed mid-meeting. Sanitized against the engine
      // that is actually running, narrowed to what its protocol can change
      // on an open session, and answered with exactly what was applied —
      // everything else waits for the next recording, and the client knows
      // which is which from the same shared specs.
      const engineName = conn.engineName;
      const streams = conn.streams;
      if (conn.state !== 'live' || !engineName || !streams) {
        this.send(ws, { type: 'tuned', applied: [] });
        return;
      }
      const live = pickLiveTuning(engineName, sanitizeTuning(engineName, msg.settings));
      // Applied only where a session actually took it — an engine with no
      // update channel answers nothing applied, exactly as it did when there
      // was one session to ask.
      const applied = Object.keys(live).length > 0 && streams.update(live) ? Object.keys(live) : [];
      this.send(ws, { type: 'tuned', applied });
      return;
    }
    if (msg.type === 'set_notes_method') {
      // The record first, because that is what the NEXT tick reads and what
      // survives a reload; the line in the doc is the visible half of the
      // same fact. Nothing already written is touched, and no answer goes
      // back — the fold that sent it already shows the row it picked.
      // A DURABLE WRITE ON THE DOC, so it takes the same sign-in decision the
      // `start` frame takes. Without this the frame was a way around the REST
      // route's visitor check that needed no meeting at all: open the socket,
      // send one frame, and the doc's preference is changed by somebody who
      // may not write to it. The row is told it was refused, the same answer
      // an unwritable record gets, so the fold rolls back rather than sitting
      // on a switch that did not happen.
      if (ws.data.readOnly) {
        this.send(ws, { type: 'notes_method', method: msg.method, recorded: false });
        this.send(ws, {
          type: 'error',
          message: 'Sign in to change the note-taker — it is saved on this doc.',
        });
        return;
      }
      const meeting = conn.meeting;
      const recorded =
        this.deps.setNotesMethod?.({
          docId: ws.data.docId,
          ...(meeting ? { meetingId: meeting.meetingId } : {}),
          method: msg.method,
          ...(msg.by ? { by: msg.by } : {}),
        }) ?? false;
      // ONLY WHAT WAS RECORDED IS ANNOUNCED. A doc that says a switch
      // happened while the next tick composes on the old method is worse
      // than a switch that visibly did nothing.
      if (recorded && conn.state === 'live') {
        conn.notes?.noteMethodChange(notesMethodLabel(msg.method), msg.by);
      }
      // AND THE CHOOSER IS TOLD EITHER WAY. It moved its row the moment the
      // pick happened, because a preference must not sit on a spinner; this
      // is what makes that optimism honest. The at-rest route has always
      // answered — this is the same answer, one surface over.
      this.send(ws, { type: 'notes_method', method: msg.method, recorded });
      return;
    }
    if (msg.type === 'stream_state') {
      // ONLY THE RECORD. There is nothing to answer and nothing to change
      // about the audio path: the frames on this socket are already only the
      // frames the streams that are alive produce. What this buys is that the
      // durable transcript says a stretch of the meeting was not heard,
      // instead of running the words either side of it together.
      conn.meeting?.recordGap(msg.stream, msg.state, msg.reason);
      return;
    }
    if (msg.type === 'no_audio') {
      // The browser's own report that its capture produced nothing. Only the
      // log hears it: the strip has already told the person. Once per
      // connection, and only for a meeting this socket is running — a page
      // that sent it in a loop must not be a way to fill the log.
      if (conn.reportedNoAudio || (conn.state !== 'opening' && conn.state !== 'live')) return;
      conn.reportedNoAudio = true;
      this.log(
        `[meeting] no audio from the mic doc=${ws.data.docId} meeting=${conn.meeting?.meetingId ?? 'none'} context=${msg.contextState} rate=${msg.sampleRate} blocks=${msg.blocks}`,
      );
      return;
    }
    if (msg.type === 'name_speaker') {
      // Both the record and the notes pipeline learn the name; the strip
      // that sent it already knows. Nothing to answer.
      const name = speakerSureName(msg.name);
      conn.meeting?.nameSpeaker(msg.speaker, name);
      conn.notes?.nameSpeaker(msg.speaker, name);
      return;
    }
    // The person asked. Remembered on the connection so the close that
    // follows says the person ended it rather than reading its own tidy 1000
    // as the whole story.
    conn.endedCause = 'client-stop';
    this.track(this.stop(ws, conn, true));
  }

  /** A binary audio frame. */
  onAudio(ws: MeetingClient, chunk: Uint8Array): void {
    const conn = this.conns.get(ws);
    if (!conn) return;
    if (conn.state === 'opening' || conn.state === 'live') conn.heardBytes += chunk.byteLength;
    if (conn.state === 'opening') {
      // The client is allowed to talk before the handshake finishes, and the
      // words spoken in that window are as real as any other. Bounded so a
      // client streaming into an engine that never answers cannot grow this
      // without limit — roughly a few seconds of 16 kHz audio.
      if (conn.pending.length < 256) {
        conn.pending.push(chunk);
        conn.pendingRecv.push(Date.now());
      } else if (conn.ledgerTrusted) {
        // The buffer is full, so this frame is being dropped — and the two
        // sides count frames independently: the client numbers what it SENT,
        // the ledger numbers what we FORWARDED. From the first dropped frame
        // the two ordinals name different audio, and every later sample would
        // be priced against an emit one frame per drop too early, with
        // nothing on screen to say so. Refuse to measure rather than measure
        // wrongly; the transcript itself is unaffected.
        conn.ledgerTrusted = false;
        conn.pendingRecv = [];
      }
      return;
    }
    if (conn.state !== 'live') return;
    this.deliver(conn, chunk, Date.now());
  }

  /**
   * One frame off the wire into the meeting that owns it: split from its
   * stream byte where there is one, teed to that stream's audio file, then
   * fed to that stream's engine.
   *
   * `recvMs` is when the frame ARRIVED, which is not now for a frame that
   * waited out the handshake — that wait belongs to the server's own leg of
   * the latency budget rather than disappearing into the engine's.
   */
  private deliver(conn: Conn, frame: Uint8Array, recvMs: number): void {
    let stream: MeetingStreamId = 'mic';
    let chunk = frame;
    if (conn.tagged) {
      const split = untagAudioFrame(frame);
      // A frame whose tag names no stream is dropped rather than guessed at:
      // feeding it to whichever engine came first would put the room's words
      // under the remote group in a record nothing can correct afterwards.
      if (!split) return;
      stream = split.stream;
      chunk = split.chunk;
    } else {
      stream = conn.streams?.streams[0] ?? 'mic';
    }
    // Teed to the meeting's retained audio before the engine sees it — the
    // same bytes, so a replay hears exactly what the engine heard, and under
    // the stream's own name so `segment-N-<stream>.pcm` says where it came
    // from.
    conn.meeting?.recordAudio(chunk, stream);
    if (conn.meeting) this.coverage.frame(conn.meeting.meetingId);
    // Recorded BEFORE the send: an engine may answer inside it, and the turn
    // it answers with has to find this chunk already in the ledger.
    conn.ledgers?.get(stream)?.record(chunk.byteLength, recvMs, Date.now());
    conn.streams?.send(stream, chunk);
  }

  /**
   * The socket went away. Whatever it was holding ends here — and the log
   * says WHY it went.
   *
   * `code` and `reason` are what the transport reported, passed straight
   * through from Bun's close handler. They are the only evidence that
   * distinguishes a tab closing from a network that vanished, and without
   * them a run of drops inside one meeting is indistinguishable from a person
   * pressing Stop five times.
   *
   * The ids are read BEFORE the teardown: `stop()` detaches the connection's
   * meeting before it awaits the engine's flush, so a line built afterwards
   * would name no meeting on exactly the closes worth reading.
   */
  onClose(ws: MeetingClient, code?: number, reason?: string): void {
    const conn = this.conns.get(ws);
    if (!conn) return;
    this.conns.delete(ws);
    // Something that is not the transport already decided this ending: the
    // person's `stop` frame, or the silence deadline. Either outranks the
    // code, which by then is only describing how the browser tidied up.
    const cause = conn.endedCause ?? meetingCloseCause(code);
    const recording = conn.state === 'opening' || conn.state === 'live';
    this.log(
      `[meeting] socket closed doc=${ws.data.docId} meeting=${conn.meeting?.meetingId ?? 'none'} ` +
        `cause=${cause} code=${code ?? 'none'} recording=${recording ? 'yes' : 'no'} ` +
        `audioBytes=${conn.heardBytes}` +
        // The peer wrote this text, so it goes through the same scrubber an
        // engine's error does: one line, no payload, nothing forgeable.
        (reason ? ` detail=${engineErrorForLog(reason)}` : ''),
    );
    // The close is the instant this meeting stopped being heard. Closing the
    // engine session and flushing the notes are both awaited below it, so the
    // clock `stop()` reads by default can be seconds later — seconds a
    // reconnect would then count as recorded. See `MeetingRecord.endedAt`.
    this.track(this.stop(ws, conn, false, undefined, cause, this.deps.store.clock()));
  }

  private track(work: Promise<void>): void {
    this.inFlight.add(work);
    void work.finally(() => this.inFlight.delete(work));
  }

  /**
   * Every live meeting ends — server shutdown.
   *
   * Awaits the teardowns already running first: a shutdown force-closes the
   * audio sockets, and each one's `onClose` is mid-flush when this is called.
   * `stopAll()` after them is the belt — it ends a meeting whose connection
   * never produced a close at all, so a restart never reads a doc as
   * recording by a socket that is gone.
   */
  async dispose(): Promise<void> {
    // Looped, not a single `allSettled`: finishing a handshake ENQUEUES the
    // deferred teardown, so the set is refilled by the very thing being
    // waited on.
    //
    // allSettled, and bounded: one meeting whose engine refuses to close must
    // keep neither the others' notes nor the process itself out of the flush
    // that follows. A shutdown that cannot finish is worse than a lost
    // sentence — SIGTERM comes through here.
    const deadline = Date.now() + (this.deps.disposeDrainMs ?? DISPOSE_DRAIN_MS);
    while (this.inFlight.size > 0 && Date.now() < deadline) {
      await raceDeadline(Promise.allSettled([...this.inFlight]), deadline - Date.now());
    }
    this.coverage.dispose();
    this.deps.store.stopAll();
  }

  /** The clock the window is measured against; `Date.now` in production. */
  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /**
   * Start this meeting's silence deadline again, from the last words.
   *
   * Called when the meeting goes live and on every settled turn, which is
   * what makes the window "since the recording started, or since the last
   * words" rather than a cap on a meeting's length. Only a LIVE connection
   * arms one: the engine's closing flush settles the final turn after `stop()`
   * has already detached the meeting, and a deadline armed there would outlive
   * the recording it was about.
   *
   * WHAT IS LEFT OF THE WINDOW, NOT A FRESH ONE. A dropped socket that
   * reconnects resumes the SAME recording, and re-arming from the moment of
   * the reconnect would hand a silent room another fifteen minutes every time
   * the network hiccuped — which is exactly the meeting nobody notices that
   * this window exists to end. So the relay remembers when each meeting last
   * had evidence of content (`silenceSince`, keyed by meeting id, and
   * therefore surviving the connection), and schedules the remainder.
   */
  private armSilence(ws: MeetingClient, conn: Conn, heardWords = false): void {
    this.clearSilence(conn);
    if (conn.state !== 'live') return;
    const meetingId = conn.meeting?.meetingId;
    const now = this.now();
    // No meeting id can only mean no meeting to time out.
    if (meetingId === undefined) return;
    // Words settled since the last arm restart the window; anything else
    // (going live, a resume taking over) keeps whatever baseline the meeting
    // already had, which is what survives a reconnect.
    const since = heardWords ? now : (this.silenceSince.get(meetingId) ?? now);
    this.silenceSince.set(meetingId, since);
    for (const [id, at] of this.silenceSince) {
      if (now - at > SILENCE_TIMEOUT_MS * 2) this.silenceSince.delete(id);
    }
    const remaining = Math.max(0, SILENCE_TIMEOUT_MS - (now - since));
    const schedule =
      this.deps.schedule ??
      ((ms: number, fn: () => void): (() => void) => {
        const timer = setTimeout(fn, ms);
        // A pending deadline must never be the reason a process stays up.
        (timer as { unref?: () => void }).unref?.();
        return () => clearTimeout(timer);
      });
    conn.cancelSilence = schedule(remaining, () => {
      // Cleared first: the stop below runs the ordinary teardown, and a
      // canceller for a deadline that has already fired cancels nothing.
      conn.cancelSilence = null;
      if (conn.state !== 'live') return;
      // Down the same path a person's Stop takes — the engine flushes, the
      // notes land, the record is stopped — carrying the reason so the record
      // and the strip can both say why nobody pressed anything.
      conn.endedCause = 'silence';
      this.track(this.stop(ws, conn, true, 'silence'));
    });
  }

  /**
   * Drop this meeting's silence deadline, however the meeting is ending.
   *
   * The baseline in `silenceSince` is deliberately NOT dropped here, and
   * there is no place that drops it on purpose. A socket that goes away
   * mid-recording STOPS the meeting — and a resume undoes that stop, same id
   * and same recording — so "this meeting stopped" is not "this meeting is
   * over", and a delete keyed on it is exactly the fresh window a reconnect
   * must not get. `armSilence` sweeps instead: a baseline older than twice
   * the window belongs to a meeting that either ended or was timed out long
   * ago, since a live one is re-armed before its own window runs out.
   */
  private clearSilence(conn: Conn): void {
    conn.cancelSilence?.();
    conn.cancelSilence = null;
  }

  private send(ws: MeetingClient, msg: MeetingServerMessage): void {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // A socket that went away between the event and this write is the
      // normal end of a meeting, not a failure worth logging.
    }
  }

  /** The engine names a client may ask for here, default first. */
  engineNames(): string[] {
    return this.deps.engines.map((e) => e.name);
  }

  private async start(
    ws: MeetingClient,
    conn: Conn,
    sampleRate: number,
    mode: CaptureMode,
    speakers?: number,
    engineName?: string,
    rawTuning?: Record<string, unknown>,
    participant?: string,
    source?: MeetingCaptureSource,
    resume?: { meetingId: string; heldMs?: number },
    handoff = false,
    takeNotes = true,
  ): Promise<void> {
    if (conn.state !== 'idle') return;
    // Before any refusal below can return: a socket may start a SECOND
    // meeting after a stop, and the last meeting's ending is not this one's.
    // Left set — which is what happened while this sat after the
    // `already_recording` return, the refusal a resume racing a dropped
    // socket's teardown actually gets — the person's earlier Stop labels a
    // drop that had nothing to do with them.
    conn.endedCause = null;
    const docId = ws.data.docId;
    // No name means the first configured engine — the server's default, and
    // exactly what every client sent before the choice existed. A name the
    // server cannot open is refused rather than substituted: a person who
    // picked an engine must not be silently billed on a different one.
    const engine =
      engineName === undefined
        ? (this.deps.engines[0] ?? null)
        : (this.deps.engines.find((e) => e.name === engineName) ?? null);
    if (!engine) {
      this.send(ws, {
        type: 'unavailable',
        reason: 'not_configured',
        message:
          engineName === undefined
            ? 'No transcription engine is configured on this server.'
            : `The ${engineName} transcription engine is not configured on this server.`,
      });
      return;
    }
    // The person's Advanced Options, sanitized against the engine that will
    // actually run. What they left open is filled in below, once the doc is
    // claimed (`engineOptionsFor`).
    const tuning = rawTuning !== undefined ? sanitizeTuning(engine.name, rawTuning) : undefined;
    // Claim the doc BEFORE the handshake: two sockets starting at once would
    // otherwise both pass the check and both open a billed session.
    // Which captures this meeting is carrying. More than one means every
    // audio frame on this socket wears a stream byte, and it means two billed
    // engine sessions — the mic-plus-Mac-audio meeting's whole cost.
    // A PERSON'S OWN DOC GETS ITS NOTES IN A DOC OF THEIR OWN, and a page
    // that can follow is sent there before anything opens: no meeting id, no
    // engine session, no bill. The page records on the notes doc, which is a
    // huddle and writes in place, so the notes land in the editor the person
    // is watching. A client that cannot follow (no `handoff`) records here,
    // and the notes sink sends its notes to the same kind of doc itself.
    // A doc somebody is already recording is refused below as before, rather
    // than handed a second notes doc, and a press while the notes doc itself
    // is recording is sent to that same notes doc.
    if (
      handoff &&
      takeNotes &&
      resume === undefined &&
      this.deps.store.active(docId) === undefined
    ) {
      const moved = this.deps.notes?.handOffNotesDoc?.(
        docId,
        (d) => this.deps.store.active(d) !== undefined,
      );
      if (moved) {
        this.send(ws, { type: 'notes_doc', ...moved });
        return;
      }
    }
    const streams = streamsForSource(source ?? 'mic');
    const opening = {
      docId,
      engine: engine.name,
      sampleRate,
      mode,
      source: source ?? 'mic',
      ...(participant !== undefined ? { participant } : {}),
    };
    // A client whose socket dropped mid-recording asks for the meeting it was
    // already in. Taken only for one this server can still find and nobody
    // else is holding; otherwise a NEW meeting opens and `ready` says the
    // resume did not happen, which is what the strip turns into a sentence.
    // Silently starting a new meeting under the old id's name is the one
    // thing this must never do: the transcript is append-only.
    // THE SAME PERSON TAKES THEIR OWN MEETING BACK. A socket that went quiet
    // (a phone in the background) still holds the doc, so a press or a resume
    // from the person it proved closes it and resumes ITS meeting — whatever
    // id this frame named, because the frame is a claim. Anyone else, and any
    // socket that proved nobody, falls through to the refusal below.
    const holder = this.holders.get(docId);
    const takenId =
      holder &&
      holder.ws !== ws &&
      holder.conn.state === 'live' &&
      samePerson(holder.ws.data.author, ws.data.author)
        ? holder.conn.meeting?.meetingId
        : undefined;
    if (holder && takenId !== undefined) {
      // Held in `opening` across the await, so a second start on this socket
      // is ignored, audio buffers, and a close here is honoured once open.
      conn.state = 'opening';
      await this.takeOver(holder.ws, holder.conn);
      conn.state = 'idle';
    }
    const resumeId = takenId ?? resume?.meetingId;
    const resumed =
      resumeId !== undefined
        ? this.deps.store.resume({
            ...opening,
            meetingId: resumeId,
            // Shortens the gap this resume writes by the audio about to be
            // replayed on this very socket. See `appendReconnectGap`.
            ...(resume?.meetingId === resumeId && resume.heldMs !== undefined
              ? { heldMs: resume.heldMs }
              : {}),
          })
        : null;
    // A taken-over meeting is resumed or nothing: starting a new one in its
    // place would be a second meeting the person never asked for.
    const meeting = resumed ?? (takenId !== undefined ? null : this.deps.store.start(opening));
    if (!meeting) {
      // Whatever arrived during a takeover that then failed belongs to no
      // meeting, and a close that arrived during it has nothing to stop.
      conn.pending = [];
      conn.pendingRecv = [];
      conn.pendingStop = null;
      this.send(ws, {
        type: 'unavailable',
        reason: 'already_recording',
        message: 'This doc is already being recorded by another connection.',
      });
      return;
    }
    conn.state = 'opening';
    conn.heardBytes = 0;
    conn.reportedNoAudio = false;
    conn.resumed = resumed !== null;
    conn.meeting = meeting;
    this.holders.set(docId, { ws, conn });
    conn.engineName = engine.name;
    conn.tagged = streams.length > 1;
    // The notes pipeline exists for exactly the meeting's lifetime. Created
    // before the handshake so the closure below can feed it, but it holds no
    // resource until a turn arrives — abandoning it on a failed handshake
    // leaks nothing.
    // A meeting that asked for no notes (`notes: false`) gets no pipeline at
    // all, so nothing is composed and nothing is written into the doc.
    const notesDeps = takeNotes ? this.deps.notes : undefined;
    // Held as a local, not read back off `conn`: `stop()` detaches the conn's
    // fields BEFORE awaiting the engine close, and the close is what settles
    // the turn in progress — the meeting's last sentence must still have a
    // pipeline to land in when that settle arrives.
    const notes = notesDeps
      ? beginNotesSession(
          {
            // Spread, never mutated: the deps (and the ownership ledger their
            // sink holds) are shared with the bot relay, so the per-socket
            // lifecycle callback is layered on a copy.
            ...notesDeps,
            onTickLifecycle: (e) => {
              this.send(ws, {
                type: 'notes_progress',
                tick: e.tick,
                phase: e.phase,
                turns: [...e.turns],
              });
              notesDeps.onTickLifecycle?.(e);
            },
            // The local `meeting`, not the conn's: the last tick runs inside
            // `stop()`, after the conn has let go of it.
            onSpeakerNamed: (n) => meeting.nameSpeaker(n.speaker, n.name, 'notes'),
            labelElsewhere: (label) =>
              labelElsewhere(this.deps.store, docId, meeting.meetingId, label),
          },
          {
            docId,
            meetingId: meeting.meetingId,
            // So the first bullet of a resumed leg reads the name the person
            // already gave, rather than "Speaker A" for the rest of the
            // meeting. Seeded, not replayed: nothing written is rewritten.
            speakerNames: { ...meeting.speakerNames },
          },
        )
      : null;
    conn.notes = notes;
    // Held as a local for the same reason `notes` is: `stop()` detaches the
    // conn's fields before awaiting the engine close, and the flushed final
    // turn still deserves a mark.
    // BUILT FOR EVERY MEETING NOW, not only a `?timing=1` one. Two different
    // readers want it and only one of them is opt-in: the strip's stage
    // readout still needs `wantsTiming` (and `timingFor` below still checks
    // it, so no frame gains a timing block it did not before), while the
    // notes pipeline needs the same ledger to say when a word was SPOKEN —
    // which is the start of the wait the ten-second goal is written against,
    // and cannot be an opt-in on a number that has to be true of ordinary
    // meetings. It is a bounded ring of four numbers a chunk, about two
    // minutes deep.
    const ledgers = new Map<MeetingStreamId, AudioChunkLedger>(
      streams.map((stream) => [stream, new AudioChunkLedger(sampleRate)]),
    );
    conn.ledgers = ledgers;
    /**
     * When the last word of a frame was said, on this server's clock.
     *
     * The chunk that carried the word arrived at `recvMs` and closed at
     * `chunkAudioEndMs` of the audio stream; the word ended `chunkAudioEndMs
     * - audioEndMs` of audio earlier, and audio runs in real time, so that
     * difference is real elapsed time. Undefined when the engine reports no
     * word offsets or the chunk has aged out of the ring — the notes timing
     * record then says it does not know, rather than guessing.
     */
    const spokenAtOf = (
      stream: MeetingStreamId,
      audioEndMs: number | undefined,
    ): number | undefined => {
      if (audioEndMs === undefined || !conn.ledgerTrusted) return undefined;
      const chunk = ledgers.get(stream)?.chunkAt(audioEndMs);
      if (!chunk) return undefined;
      // `chunkAt` clamps an offset past the newest chunk to that chunk, so an
      // engine whose stream clock runs ahead of our byte count would
      // extrapolate FORWARD past the moment the audio arrived. Nobody speaks
      // in the future; the arrival is the floor.
      return Math.min(chunk.recvMs, chunk.recvMs - (chunk.audioEndMs - audioEndMs));
    };
    // A local for the same reason `notes` and `ledger` are: `stop()` detaches
    // the conn's fields before the engine's flush settles the final turn, and
    // that turn still has to be numbered under this meeting.
    const turnBase = meeting.turnBase;

    let streamSet: MeetingStreamSet;
    try {
      const asked = engineOptionsFor({
        engineName: engine.name,
        docId,
        at: meeting.startedAt,
        mode,
        speakers,
        tuning,
        room: this.deps.room,
      });
      const options = asked instanceof Promise ? await asked : asked;
      streamSet = await openMeetingStreamSet({
        engine,
        streams,
        session: {
          sampleRate,
          // The mode is the only thing that turns diarization on, and it turns
          // it on for the ENGINE SESSION — there is no later switch.
          detectSpeakers: detectsSpeakers(mode),
          // And how many voices it may name. Same one-shot rule: the cap is
          // part of the session's configuration, so a person arriving late does
          // not raise it.
          // The tuning holds the knobs the person moved, already clamped into
          // this engine's ranges, and the board's key terms. An untouched knob
          // is absent, so the engine's own default runs.
          ...options,
        },
        onTurn: (turn) => {
          // Above whatever this meeting already recorded. Zero for a fresh
          // meeting, so every ordinary meeting's frames are byte-for-byte
          // what they were; on a resumed one it is what keeps the numbering
          // running on rather than starting again on top of the words
          // already on disk — see `ActiveMeeting.turnBase`.
          const turnId = turn.turn + turnBase;
          this.send(ws, {
            type: 'transcript',
            turn: turnId,
            text: turn.text,
            final: turn.final,
            ...(turn.speaker !== undefined ? { speaker: turn.speaker } : {}),
            // Which half of a two-stream meeting spoke. Absent on every
            // single-stream meeting, where there is only one answer.
            ...(turn.group !== undefined ? { group: turn.group } : {}),
            // The ledger is a local (see above) but the PERMISSION is read
            // off the connection every frame: the ledger is built before the
            // handshake is awaited, and audio dropped during that wait
            // withdraws the permission after the fact.
            ...timingFor(
              conn.wantsTiming && conn.ledgerTrusted ? (ledgers.get(turn.stream) ?? null) : null,
              turn.audioEndMs,
              turn.engineMs,
            ),
          });
          // Only settled turns reach the file. A partial is a view of a turn
          // still being revised, and the record keeps what the turn became.
          if (turn.final) {
            meeting.recordTurn(turnId, turn.text, turn.speaker);
            // Words settled, so the meeting has content and the window starts
            // again — the one call that moves the baseline forward. A PARTIAL
            // does not count: it is the engine still revising, and a room of
            // noise can produce them for as long as it is noisy.
            this.armSilence(ws, conn, true);
          }
          // The notes pipeline sees EVERY frame: a partial is speech in
          // progress, which is exactly the evidence that defers a pause tick.
          // Under the meeting's numbering, not the session's: the ids it
          // reports back on `notes_progress` are the ones the strip has.
          const numbered = { ...turn, turn: turnId };
          const spokenAt = spokenAtOf(turn.stream, turn.audioEndMs);
          const ears = this.deps.ears;
          if (!ears) {
            notes?.onTurn(numbered, spokenAt);
            return;
          }
          ears.heard(docId, numbered);
          ears.toNotes(docId, () => notes?.onTurn(numbered, spokenAt), {
            turn: turnId,
            text: turn.text,
            final: turn.final,
          });
        },
        onError: (message) => {
          // Scrubbed first: the vendor wrote this text, not us.
          this.log(
            `[meeting] engine error doc=${docId} meeting=${meeting.meetingId} engine=${engine.name}: ${engineErrorForLog(message)}`,
          );
          this.send(ws, { type: 'error', message });
        },
        onLost: () => {
          // ENDED, NOT REOPENED. The usual cause is a phone in the background:
          // no audio arrives, the engine times the session out, and a new
          // session would time out the same way and bill for it. Ending frees
          // the doc, so the next Record press starts rather than being refused
          // while a silent socket holds it. A late close from a meeting this
          // connection already finished is not this one's.
          if (conn.meeting !== meeting) return;
          conn.endedCause = 'engine-lost';
          this.track(this.stop(ws, conn, true, undefined, 'engine-lost'));
        },
      });
    } catch (err) {
      // The doc must not be left marked as recording by a session that never
      // opened, or the next attempt answers `already_recording` forever.
      meeting.stop();
      this.release(docId, ws);
      conn.state = 'idle';
      conn.meeting = null;
      conn.engineName = null;
      conn.tagged = false;
      // Nothing has fed it, so there is nothing to flush — just let it go.
      conn.notes = null;
      // The socket stays open after `unavailable`, so a client may retry
      // `start` on this same connection — and audio buffered during THIS
      // failed handshake must not be replayed into that next meeting's
      // append-only transcript.
      conn.pending = [];
      conn.pendingRecv = [];
      conn.ledgers = null;
      conn.pendingStop = null;
      this.clearSilence(conn);
      this.log(
        `[meeting] engine unavailable doc=${docId} meeting=${meeting.meetingId} engine=${engine.name}: ${engineErrorForLog(err instanceof Error ? err.message : String(err))}`,
      );
      this.send(ws, {
        type: 'unavailable',
        reason: 'engine_unavailable',
        message: err instanceof Error ? err.message : 'the transcription engine refused',
      });
      return;
    }

    conn.streams = streamSet;
    conn.state = 'live';
    // Gaps the record already holds — a reconnect's, written by the resume
    // just now — so the page's "of N" survives a restart.
    const record = this.deps.store.list(docId).find((m) => m.meetingId === meeting.meetingId);
    this.coverage.legStarted(meeting, {
      streams,
      gapsClosed: record ? coverageOfRecord(record, this.now()).gaps.length : 0,
      withNotes: notes !== null,
    });
    this.deps.ears?.started(docId, (markdown) => notes?.noteAside(markdown));
    // From the moment the meeting is live, not from the first word: a
    // recording that hears nothing at all is exactly the one this window
    // exists to end.
    this.armSilence(ws, conn);
    // Whatever was said during the handshake goes in FIRST, and before any
    // pending stop: a meeting ended a second after it started still owes the
    // speaker the sentence they had already begun.
    for (let i = 0; i < conn.pending.length; i++) {
      // `recvMs` is when the frame actually arrived, so the wait for the
      // handshake reads as the server holding it — which is what happened —
      // instead of disappearing into the engine's leg.
      this.deliver(conn, conn.pending[i] as Uint8Array, conn.pendingRecv[i] ?? Date.now());
    }
    conn.pending = [];
    conn.pendingRecv = [];
    // Broadcast before the stop check so `meeting.started` and
    // `meeting.stopped` always reach the doc's other viewers as a pair — a
    // lone `stopped` reads as a meeting they missed the beginning of.
    this.deps.broadcast(docId, {
      event: 'meeting.started',
      docId,
      meetingId: meeting.meetingId,
      startedAt: meeting.startedAt,
      engine: engine.name,
    });
    // A stop (or a closed tab) that arrived during the handshake: honour it
    // now, and skip `ready` — the client is not waiting to be told it may
    // speak, it is waiting to be told the meeting ended.
    const asked = conn.pendingStop;
    if (asked) {
      conn.pendingStop = null;
      await this.stop(ws, conn, asked.reply, undefined, asked.cause, asked.closedAt);
      return;
    }
    this.send(ws, {
      type: 'ready',
      meetingId: meeting.meetingId,
      startedAt: meeting.startedAt,
      engine: engine.name,
      // Only ever present on a resume that was TAKEN. A client that asked and
      // reads nothing here knows it is in a new meeting, with a new section,
      // and says so rather than leaving the split unexplained.
      ...(resumed ? { resumed: true } : {}),
      // What was actually opened, so the strip reports the session being
      // billed rather than the one it asked for.
      mode,
      // The cast this doc already has names for, carried in whether this is
      // a resume, a new meeting after a resume was refused, or an ordinary
      // stop-and-start. The strip empties its own map when a meeting opens,
      // so the server is the one place that can say the room is the same one.
      ...(Object.keys(meeting.speakerNames).length > 0
        ? { speakers: { ...meeting.speakerNames } }
        : {}),
    });
  }

  /** Forget this socket as the doc's holder, if it still is. */
  private release(docId: string, ws: MeetingClient): void {
    if (this.holders.get(docId)?.ws === ws) this.holders.delete(docId);
  }

  /**
   * End the older socket's leg of a meeting the same person is taking back.
   *
   * Told first, in a frame the strip renders as an end, and then closed: a
   * page that is still awake must not reconnect and take the meeting back
   * again. The leg ends as a resumable one, so the notes treat it as a drop
   * rather than the end of the conversation, and the caller resumes the same
   * meeting id on the new socket — the transcript is appended to, never
   * restarted.
   */
  private async takeOver(oldWs: MeetingClient, oldConn: Conn): Promise<void> {
    this.send(oldWs, { type: 'error', message: TAKEN_OVER_MESSAGE });
    oldConn.endedCause = 'taken-over';
    const ending = this.stop(oldWs, oldConn, false, undefined, 'taken-over', Date.now());
    try {
      oldWs.close?.(TAKEOVER_CLOSE_CODE, 'taken over');
    } catch {
      // Already gone, which is the state being asked for.
    }
    await ending;
  }

  /**
   * `reply` is false when the socket is already gone. `reason` is set only
   * when the SERVER ended the meeting — today, the silence deadline — and
   * travels to the record and to the strip so neither has to guess why a
   * recording nobody stopped is over.
   */
  private async stop(
    ws: MeetingClient,
    conn: Conn,
    reply: boolean,
    reason?: MeetingStopReason,
    cause?: MeetingCloseCause,
    closedAt?: number,
  ): Promise<void> {
    if (conn.state === 'opening') {
      // The handshake is still out; `start` finishes the job when it lands.
      conn.pendingStop = {
        reply,
        ...(closedAt !== undefined ? { closedAt } : {}),
        ...(cause !== undefined ? { cause } : {}),
      };
      return;
    }
    if (conn.state !== 'live') return;
    conn.state = 'ending';
    // Before anything is awaited: a deadline that fired while the engine was
    // flushing would find a connection already ending and stop nothing, but a
    // canceller left behind on an idle connection is a timer nobody owns.
    this.clearSilence(conn);
    const meeting = conn.meeting;
    const stampNow = STAMPED_AT_STOP.has(cause ?? conn.endedCause ?? 'client-stop');
    const withNotes = conn.notes !== null;
    if (meeting) this.coverage.legEnded(meeting.meetingId, closedAt ?? this.now(), stampNow);
    const streams = conn.streams;
    const notes = conn.notes;
    this.release(ws.data.docId, ws);
    conn.streams = null;
    conn.meeting = null;
    conn.notes = null;
    conn.engineName = null;
    conn.tagged = false;
    conn.pending = [];
    conn.pendingRecv = [];
    conn.ledgers = null;
    // Closing the session is what flushes the turn in progress, so the last
    // sentence of a meeting reaches `onTurn` — and therefore the file —
    // before the record is stopped.
    try {
      await streams?.close();
    } catch (err) {
      console.error('[meeting] engine close failed:', err);
    }
    // Whatever a question out held back reaches the notes before they flush.
    this.deps.ears?.ended(ws.data.docId);
    // AFTER the close: the flush above settles the turn in progress, and the
    // meeting's last sentence belongs in its notes as much as in its file.
    try {
      await notes?.end();
    } catch (err) {
      console.error('[meeting] notes flush failed:', err);
    }
    conn.state = 'idle';
    if (!meeting) return;
    const record = meeting.stop(reason, closedAt);
    if (stampNow) this.stampCoverage(meeting.docId, record.meetingId, withNotes);
    this.log(
      `[meeting] ended doc=${meeting.docId} meeting=${record.meetingId} ` +
        // The same vocabulary the `socket closed` line uses, so one grep
        // answers both halves of a meeting that went wrong. `client-stop`
        // when nothing else claimed it: reaching here with no cause at all
        // means a `stop` frame took the ordinary path.
        `endedBy=${cause ?? conn.endedCause ?? 'client-stop'} ` +
        `audioBytes=${conn.heardBytes} turns=${record.turns ?? 0}${conn.resumed ? ' resumed=true' : ''}`,
    );
    if (reply) {
      this.send(ws, {
        type: 'stopped',
        meetingId: record.meetingId,
        endedAt: record.endedAt ?? Date.now(),
        // Absent on every ordinary stop, which is what keeps an older client
        // reading exactly what it always read.
        ...(reason !== undefined ? { reason } : {}),
      });
    }
    this.deps.broadcast(meeting.docId, {
      event: 'meeting.stopped',
      docId: meeting.docId,
      meetingId: record.meetingId,
      endedAt: record.endedAt ?? Date.now(),
      turns: record.turns ?? 0,
      ...(reason !== undefined ? { reason } : {}),
    });
    // AFTER the record is stopped, and only here: this is the first moment
    // anything knows whether the conversation is over or whether a browser is
    // about to reconnect to it. The notes sink holds a bad meeting's review
    // item until this says the meeting is done with.
    this.deps.notes?.onLegEnded?.(
      { docId: meeting.docId, meetingId: record.meetingId },
      { resumable: legIsResumable(cause ?? conn.endedCause ?? 'client-stop') },
    );
  }
}
