/**
 * What a recording's engine session is told about the room: the names to
 * listen for, and how many voices it may tell apart.
 *
 * Both are fixed when the session opens, so both are worked out here, once,
 * while the page's first audio is being held.
 */
import {
  type CaptureMode,
  type MeetingTuning,
  detectsSpeakers,
  maxSpeakersFor,
  maxSpeakersFromTuning,
  speakerCapFor,
  withKeyTerms,
} from '@claude-workspaces/core';
import type { KeyTerms } from './board-key-terms.ts';
import { raceDeadline } from './race-deadline.ts';

export interface MeetingRoom {
  /** The board's key-terms file (`board-key-terms.ts`). */
  keyTerms(docId: string): KeyTerms;
  /** How many people the matching calendar event invites, when one matches. */
  invited?(docId: string, at: number): Promise<number | undefined>;
}

/** The longest a recording waits on the calendar before opening without it. */
const INVITED_WAIT_MS = 1_000;

export async function engineOptionsFor(args: {
  engineName: string;
  docId: string;
  at: number;
  mode: CaptureMode;
  speakers: number | undefined;
  /** What the person set, sanitized. Undefined from a page that sends none. */
  tuning: MeetingTuning | undefined;
  room: MeetingRoom | undefined;
}): Promise<{ maxSpeakers?: number; tuning?: MeetingTuning }> {
  const { room, docId, mode } = args;
  const board = room?.keyTerms(docId);
  const tuning = withKeyTerms(args.engineName, args.tuning ?? {}, board?.terms ?? []);
  const maxSpeakers = detectsSpeakers(mode) ? await cap() : undefined;
  return {
    ...(maxSpeakers !== undefined ? { maxSpeakers } : {}),
    ...(Object.keys(tuning).length > 0 ? { tuning } : {}),
  };

  /**
   * The number a person set, else the number of people known to be in the
   * room, else none: an uncapped session can split one voice in two, and a
   * cap that is too low puts two people under one label, which no rename can
   * undo. A page too old to send tuning keeps its fixed fallback.
   */
  async function cap(): Promise<number | undefined> {
    const set =
      (args.tuning && maxSpeakersFromTuning(args.tuning)) ??
      (args.tuning === undefined && args.speakers !== undefined
        ? maxSpeakersFor(mode, args.speakers)
        : undefined);
    if (set !== undefined) return set;
    let invited: number | undefined;
    const asked = room?.invited?.(docId, args.at);
    if (asked) {
      const read = asked.then(
        (n) => {
          invited = n;
        },
        () => {},
      );
      await raceDeadline(read, INVITED_WAIT_MS);
    }
    const known = speakerCapFor(Math.max(invited ?? 0, board?.people.length ?? 0));
    return known ?? (args.tuning === undefined ? maxSpeakersFor(mode, undefined) : undefined);
  }
}
