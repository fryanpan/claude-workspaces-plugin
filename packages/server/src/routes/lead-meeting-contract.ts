/**
 * The contracts for the board lead's line into a running meeting and for the
 * lead starting one (what a contract is: `route-contract.ts`).
 * `workspace-lead-chat.ts` serves the line and `workspace-lead-chat-start.ts`
 * the start. `say_in_meeting` reads whether the line was said, and played;
 * `start_meeting` reads the meeting it started and whose tab records it.
 */
import { Hono } from 'hono';
import { answers, json } from './route-contract.ts';

export interface MeetingSayBody {
  agentId: string;
  text: string;
}

/**
 * Held until the speaker finished, then either said or dropped. `lapsed`
 * names why a dropped line was not said.
 */
export type MeetingSayAnswer =
  | { ok: true; said: false; lapsed: string; hint: string }
  | {
      ok: true;
      said: true;
      meetingId: string;
      turn: number;
      waitedMs?: number;
      /** Played aloud only from a microphone meeting's recording tab. */
      played: boolean;
    };

export interface MeetingStartBody {
  agentId: string;
  /** The notes doc, on this board. Required unless `check`. */
  docId?: string;
  /** Run every gate and start nothing. `start_meeting` asks this before it
   *  mints a new notes doc, so a refused start leaves no doc behind. */
  check?: true;
  docTitle?: string;
  /** How the notes doc was chosen; `existing` when absent. */
  notes?: 'existing' | 'new' | 'none';
  speakers?: 'solo' | 'conversation';
}

export interface MeetingStartAnswer {
  ok: true;
  meetingId: string;
  docId: string;
  docTitle: string;
  notes: 'existing' | 'new' | 'none';
  /** The person whose attended tab holds the microphone. */
  recordingFor: { id: string; name: string };
}

/** The answer to a `check`: a start would be accepted now. */
export interface MeetingStartCheckAnswer {
  ok: true;
  check: true;
  recordingFor: { id: string; name: string };
}

export const leadMeetingContract = new Hono()
  .post(
    '/workspaces/:ws/lead-chat/meeting/say',
    json<MeetingSayBody>(),
    answers<MeetingSayAnswer>(),
  )
  .post(
    '/workspaces/:ws/lead-chat/meeting/start',
    json<MeetingStartBody>(),
    answers<MeetingStartAnswer | MeetingStartCheckAnswer>(),
  );

export type LeadMeetingContract = typeof leadMeetingContract;
