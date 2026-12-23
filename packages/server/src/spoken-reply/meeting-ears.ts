/**
 * The planning voice's ears in a planning meeting: the meeting's own
 * transcript, lent to a spoken-reply socket on the same doc.
 *
 * A planning meeting already has a microphone and a listener — the meeting
 * relay's (`meeting-protocol.ts`). A second microphone and a second listener
 * for the planning voice would pay twice for the same words and hear the room
 * twice. So the relay hands every frame it hears to `heard`, and a socket
 * whose `start` says `ears: 'meeting'` opens `engine(docId)` in place of its
 * own listener. That socket then runs the ordinary planning-voice turn: the
 * pause gate, the interview, the voice (`session.ts`).
 *
 * THE ANSWER GOES TO THE PLAN, NOT THE NOTES TOO. While the planning voice
 * has a question out, what the meeting hears next is the answer, and the
 * interview writes it under its heading. So from the question on, the frames
 * meant for the notes composer are held here (`hold`) rather than delivered.
 * When the answer is written, the turns the written words hold are dropped
 * (`placed`): the plan has them. A turn holding anything else, such as a
 * remark about the tool the plan was not given (`interview-answer.ts`), is
 * delivered whole, so the notes lose no words, at the cost of repeating an
 * answer that shared a turn with one. When nothing is written — a bare
 * "yes", "I don't know yet", the socket going — everything is delivered as
 * it was (`release`), late but whole and in order. A meeting that ends
 * delivers anything still held before the notes flush.
 *
 * The same ears serve "Claude, …" in any meeting the page records
 * (`meeting-ask.ts`): `note` writes its minute into the meeting's notes, and
 * `recentSpeech` is the room's last two minutes, which the request is asked
 * with (`voice-meeting-context.ts`).
 *
 * Nothing here is a vendor, a timer or a file: a map of listeners and a map
 * of held deliveries, keyed by doc id.
 */
import { tracked, trackedNested } from '../held-sizes.ts';
import type { EngineTurn, TranscriptionEngine } from '../transcribe.ts';
import { MEETING_HEARD_MS } from '../voice-meeting-context.ts';

/** Frames held for one answer before they are let go anyway: about ten
 *  minutes of a busy room, so a question nobody answers cannot starve the
 *  notes for the rest of the meeting. */
export const MAX_HELD_FRAMES = 2_000;

/** The meeting turn a held delivery carries. */
export interface HeldTurn {
  turn: number;
  text: string;
  final: boolean;
}

interface Held {
  deliver: () => void;
  turn?: HeldTurn;
}

interface Room {
  /** Deliveries to the notes composer, held while a question is out. */
  held: Held[] | null;
  /** Writes lines into the meeting's own notes section. */
  note: (markdown: string) => void;
  /** Settled turns, oldest first, with when each settled. */
  said: Array<{ turn: number; at: number; text: string }>;
}

function flat(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export class MeetingEars {
  private readonly listeners = trackedNested(
    'spoken-reply/meeting-ears.listeners',
    new Map<string, Set<(turn: EngineTurn) => void>>(),
  );
  private readonly rooms = tracked('spoken-reply/meeting-ears.rooms', new Map<string, Room>());

  constructor(private readonly now: () => number = () => Date.now()) {}

  /** A meeting on `docId` went live; `note` writes into its notes. */
  started(docId: string, note: (markdown: string) => void = () => {}): void {
    if (!this.rooms.has(docId)) this.rooms.set(docId, { held: null, note, said: [] });
  }

  /** Lines for the notes of the meeting on `docId` ("Claude, …"'s detail). */
  note(docId: string, markdown: string): void {
    this.rooms.get(docId)?.note(markdown);
  }

  /** The meeting on `docId` ended: whatever was held reaches the notes. */
  ended(docId: string): void {
    this.release(docId);
    this.rooms.delete(docId);
  }

  recording(docId: string): boolean {
    return this.rooms.has(docId);
  }

  /** A frame the meeting on `docId` heard. */
  heard(docId: string, turn: EngineTurn): void {
    const room = this.rooms.get(docId);
    const text = turn.text.trim();
    if (room && turn.final && text) {
      const at = this.now();
      // A turn settles once; a second final for it replaces the first.
      room.said = room.said.filter((s) => s.turn !== turn.turn && at - s.at <= MEETING_HEARD_MS);
      room.said.push({ turn: turn.turn, at, text });
    }
    for (const fn of this.listeners.get(docId) ?? []) fn(turn);
  }

  /** What the meeting on `docId` settled in the last `MEETING_HEARD_MS`. */
  recentSpeech(docId: string): string {
    const at = this.now();
    return (this.rooms.get(docId)?.said ?? [])
      .filter((s) => at - s.at <= MEETING_HEARD_MS)
      .map((s) => s.text)
      .join('\n');
  }

  /** Hand the notes composer a frame, now or once the answer is settled. */
  toNotes(docId: string, deliver: () => void, turn?: HeldTurn): void {
    const held = this.rooms.get(docId)?.held;
    if (!held) {
      deliver();
      return;
    }
    held.push(turn ? { deliver, turn } : { deliver });
    if (held.length > MAX_HELD_FRAMES) this.release(docId);
  }

  /** A question is out: what is heard next may be its answer. */
  hold(docId: string): void {
    const room = this.rooms.get(docId);
    if (room && !room.held) room.held = [];
  }

  /** `written` went into the plan: the notes never get a turn whose settled
   *  words it holds, and get every other turn, in order. */
  placed(docId: string, written: string): void {
    const room = this.rooms.get(docId);
    const held = room?.held;
    if (!room || !held) return;
    room.held = [];
    const plan = flat(written);
    const inPlan = new Set(
      held
        .filter((h) => h.turn?.final && plan.includes(flat(h.turn.text)))
        .map((h) => h.turn?.turn),
    );
    for (const h of held) if (!h.turn || !inPlan.has(h.turn.turn)) h.deliver();
  }

  /** No answer to write: everything held goes to the notes, in order. */
  release(docId: string): void {
    const room = this.rooms.get(docId);
    const held = room?.held;
    if (!room || !held) return;
    room.held = null;
    for (const h of held) h.deliver();
  }

  /** The meeting's transcript on `docId`, as a listener a spoken-reply
   *  session can open. Opening fails when no meeting is recording there. */
  engine(docId: string): TranscriptionEngine {
    return {
      name: 'meeting',
      open: async (opts) => {
        if (!this.recording(docId)) throw new Error('No meeting is recording on this doc.');
        const fn = (turn: EngineTurn): void => opts.onTurn(turn);
        let set = this.listeners.get(docId);
        if (!set) {
          set = new Set();
          this.listeners.set(docId, set);
        }
        set.add(fn);
        return {
          // The meeting's own socket carries the audio.
          send: () => {},
          close: async () => {
            const now = this.listeners.get(docId);
            now?.delete(fn);
            if (now?.size === 0) this.listeners.delete(docId);
          },
        };
      },
    };
  }
}
