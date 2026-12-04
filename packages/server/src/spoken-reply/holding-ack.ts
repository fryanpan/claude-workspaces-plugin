/**
 * "On it." — said by the server within a second of a spoken request reaching
 * a live agent, so the speaker knows they were heard while the agent is busy.
 *
 * A `voice.request` reaches an agent only at a turn boundary, so its answer
 * waits out whatever tool call is running; until then the page said nothing.
 * The acknowledgement is armed when the request goes out and fires after
 * `HOLD_ACK_AFTER_MS`, leaving room for the voice to start inside the second.
 * The agent's own answer still plays when it comes (`lead-answer.ts`). If the
 * answer arrives first, the acknowledgement is dropped: the answer is better
 * news than "On it."
 *
 * Never armed for a request saved for an absent agent (that reply already
 * says so), in a meeting (answers wait for a pause there), or when the
 * slow-answer cue (`filler-cue.ts`) already said something for this turn.
 */
import { AGENT_ACK } from '../voice-quick.ts';
import type { SpokenAnswer } from './answer.ts';
import { type GateTimers, REAL_TIMERS } from './pause-gate.ts';

/** How long after the request goes out the acknowledgement is said. Short
 *  enough that the voice's first audio still lands inside one second. */
export const HOLD_ACK_AFTER_MS = 300;

/** The route the acknowledgement's reply carries on the page. */
export const HOLD_ACK_ROUTE = 'holding';

/** The acknowledgement, as an answer the session can say. */
export function holdingAnswer(): SpokenAnswer {
  return {
    spoken: AGENT_ACK,
    points: [{ say: AGENT_ACK }],
    detail: [],
    asking: false,
    route: HOLD_ACK_ROUTE,
  };
}

/** Whether `answer` is a request a live agent took, still to be answered. */
export function awaitsLiveAgent(answer: SpokenAnswer): answer is SpokenAnswer & {
  awaiting: string;
} {
  return answer.route === 'agent' && !!answer.awaiting && !answer.spoken;
}

/** One timer per request waiting for its acknowledgement. */
export class HoldingAcks {
  private readonly armed = new Map<string, unknown>();

  constructor(
    /** Say the acknowledgement for `queueId` now. */
    private readonly say: (queueId: string) => void,
    private readonly timers: GateTimers = REAL_TIMERS,
    private readonly afterMs: number = HOLD_ACK_AFTER_MS,
  ) {}

  arm(queueId: string): void {
    this.answered(queueId);
    const handle = this.timers.set(() => {
      if (!this.armed.delete(queueId)) return;
      this.say(queueId);
    }, this.afterMs);
    this.armed.set(queueId, handle);
  }

  /** The agent answered `queueId`: true when its acknowledgement had not
   *  been said yet, and now never will be. */
  answered(queueId: string): boolean {
    const handle = this.armed.get(queueId);
    if (handle === undefined) return false;
    this.timers.clear(handle);
    this.armed.delete(queueId);
    return true;
  }

  /** The reader stopped voice, or left: nothing armed is said. */
  cancelAll(): void {
    for (const handle of this.armed.values()) this.timers.clear(handle);
    this.armed.clear();
  }
}
