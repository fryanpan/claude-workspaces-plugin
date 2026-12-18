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

interface EngineOptions {
  maxSpeakers?: number;
  tuning?: MeetingTuning;
}

/**
 * Answered at once unless there is a calendar to ask, so a recording with
 * none opens its session in the same turn its start arrived in.
 *
 * The cap is the number a person set, else the number of people invited, else
 * none. The "People" in the key-terms file say who the board meets with, not
 * who came today, so they never set it: an uncapped session can split one voice in two, and
 * a cap that is too low puts two people under one label, which no rename can
 * undo. A page too old to send tuning keeps its fixed fallback.
 */
export function engineOptionsFor(args: {
  engineName: string;
  docId: string;
  at: number;
  mode: CaptureMode;
  speakers: number | undefined;
  /** What the person set, sanitized. Undefined from a page that sends none. */
  tuning: MeetingTuning | undefined;
  room: MeetingRoom | undefined;
}): EngineOptions | Promise<EngineOptions> {
  const { room, docId, mode } = args;
  const tuning = withKeyTerms(
    args.engineName,
    args.tuning ?? {},
    room?.keyTerms(docId).terms ?? [],
  );
  const options = (maxSpeakers: number | undefined): EngineOptions => ({
    ...(maxSpeakers !== undefined ? { maxSpeakers } : {}),
    ...(Object.keys(tuning).length > 0 ? { tuning } : {}),
  });
  if (!detectsSpeakers(mode)) return options(undefined);
  const set =
    (args.tuning && maxSpeakersFromTuning(args.tuning)) ??
    (args.tuning === undefined && args.speakers !== undefined
      ? maxSpeakersFor(mode, args.speakers)
      : undefined);
  if (set !== undefined) return options(set);
  const known = (invited: number): EngineOptions =>
    options(
      speakerCapFor(invited) ??
        (args.tuning === undefined ? maxSpeakersFor(mode, undefined) : undefined),
    );
  const asked = room?.invited?.(docId, args.at);
  if (!asked) return known(0);
  let invited = 0;
  const read = asked.then(
    (n) => {
      invited = n ?? 0;
    },
    () => {},
  );
  return raceDeadline(read, INVITED_WAIT_MS).then(() => known(invited));
}
