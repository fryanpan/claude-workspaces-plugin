/**
 * One person, one voice: a spoken turn that another of that person's open
 * pages has already passed on is not passed on again.
 *
 * Two pages of one board with voice on both hear the same microphone. Each
 * page's socket has its own listener, so each heard the same sentence and
 * each sent it to the agent as its own request (Bryan, 30 Nov: "you're
 * picking up what i'm saying multiple times", with a doc page and an app page
 * open on one board). The pages are meant to agree on which one listens
 * (`workspaces-app/src/lead-chat/listening-tab.ts`), but a page cannot prove
 * to the server that it did, so the server holds the rule as well.
 *
 * Two listeners segment the same speech slightly differently and write its
 * words slightly differently, so the words cannot say whether two turns are
 * one sentence. The time does: one person says one thing at a time, so two
 * turns of theirs heard over the same seconds are the same speech. A turn is
 * the time from its first heard word to its last new word (`HeardSpan`). The
 * first socket to pass on a turn keeps it; a turn from another socket of the
 * same person on the same board whose span meets it is dropped.
 *
 * Two people are two keys, so two people talking at once are two requests.
 *
 * The agent's own answer, played from a speaker beside a page that listens,
 * comes back the same way (30 Nov: "Go ahead when you're ready" returned word
 * for word as a request a few seconds after it was said). So every answer
 * said to a person is remembered here too (`said`), and a turn of theirs
 * heard soon after whose words are mostly that answer's is dropped
 * (`echoOf`, the test `cut-in.ts` uses for a meeting's own voice).
 */

import { echoOf } from './cut-in.ts';

/** When a turn's words were heard: its first word, and its last new word. */
export interface HeardSpan {
  from: number;
  to: number;
}

/**
 * How far apart two listeners may hear the same words. Two sockets' words
 * arrive through two listener sessions, and one that opened late sends its
 * buffered audio in a burst. Distinct turns of one person are at least an
 * agent turn's end-of-speech wait apart (`AGENT_TURN_PAUSE` in `session.ts`,
 * 2.5s), so a second of slack cannot join two of them.
 */
export const SAME_VOICE_SLACK_MS = 1_000;

/** How long a passed-on turn is remembered after its last word. */
const KEEP_MS = 60_000;

/** How long after an answer is said a turn may be its echo: the page plays
 *  the answer after it is sent, and a long one takes a while. */
export const ANSWER_ECHO_MS = 30_000;
/** The share of a turn's words found in the answer, at or above which it
 *  is the answer heard back. Higher than a meeting's, because a reply to an
 *  answer often repeats some of its words ("yes, go ahead"). */
export const ANSWER_ECHO_SHARE = 0.8;
/** Fewer words than this are never taken for an echo: "Yes." or "No." after
 *  an answer holding the same word is the person replying. */
export const ANSWER_ECHO_MIN_WORDS = 3;

function words(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];
}

/** Whether `heard` is `answer` played back: enough words, nearly all its. */
export function answerEcho(heard: string, answer: string): boolean {
  const got = words(heard);
  if (got.length < ANSWER_ECHO_MIN_WORDS) return false;
  return echoOf(heard, answer, ANSWER_ECHO_SHARE);
}

interface Passed {
  owner: object;
  span: HeardSpan;
}

/** A turn a socket's judge turned down, and how to tell that socket when
 *  another socket passes on the same speech after all. */
interface TurnedDown extends Passed {
  told: () => void;
}

/** Whether a socket other than `owner` passed on a turn over the same time. */
function byOther(passed: readonly Passed[], owner: object, span: HeardSpan): boolean {
  return passed.some(
    (p) =>
      p.owner !== owner &&
      p.span.from - SAME_VOICE_SLACK_MS < span.to &&
      span.from < p.span.to + SAME_VOICE_SLACK_MS,
  );
}

export class OneVoice {
  private passed = new Map<string, Passed[]>();
  private turnedDown = new Map<string, TurnedDown[]>();
  /** Answers said to each person, newest last. */
  private answers = new Map<string, Array<{ text: string; at: number }>>();

  /** An answer was said to `person` at `at`. */
  said(person: string, text: string, at: number): void {
    const kept = (this.answers.get(person) ?? []).filter((a) => a.at > at - ANSWER_ECHO_MS);
    kept.push({ text, at });
    this.answers.set(person, kept);
  }

  /** Whether a turn heard over `span` saying `text` is an answer heard back. */
  private heardBack(person: string, span: HeardSpan, text: string): boolean {
    return (this.answers.get(person) ?? []).some(
      (a) => span.to >= a.at && span.from <= a.at + ANSWER_ECHO_MS && answerEcho(text, a.text),
    );
  }

  /**
   * Whether `owner`'s turn, heard over `span`, may be passed on: true and
   * recorded when no other socket under `person` passed on a turn heard over
   * the same time, or when `text` is an answer said to them heard back.
   */
  claim(person: string, owner: object, span: HeardSpan, text = ''): boolean {
    if (text && this.heardBack(person, span, text)) return false;
    const kept = (this.passed.get(person) ?? []).filter((p) => p.span.to > span.from - KEEP_MS);
    const echo = byOther(kept, owner, span);
    if (!echo) kept.push({ owner, span: { from: span.from, to: span.to } });
    if (kept.length > 0) this.passed.set(person, kept);
    else this.passed.delete(person);
    if (!echo) this.tellTurnedDown(person, owner, span);
    return !echo;
  }

  /**
   * `owner`'s judge turned down its turn heard over `span`. True when another
   * socket under `person` already passed on the same speech, so the verdict
   * is moot. Otherwise it is remembered, and `told` runs if another socket
   * passes the same speech on later: that page then takes back its "Not for
   * the agent" (the `passed-on` message).
   */
  turnDown(person: string, owner: object, span: HeardSpan, told: () => void): boolean {
    if (byOther(this.passed.get(person) ?? [], owner, span)) return true;
    const kept = (this.turnedDown.get(person) ?? []).filter((t) => t.span.to > span.from - KEEP_MS);
    kept.push({ owner, span: { from: span.from, to: span.to }, told });
    this.turnedDown.set(person, kept);
    return false;
  }

  private tellTurnedDown(person: string, owner: object, span: HeardSpan): void {
    const list = this.turnedDown.get(person);
    if (!list) return;
    const same = list.filter((t) => byOther([t], owner, span));
    const kept = list.filter((t) => !same.includes(t) && t.span.to > span.from - KEEP_MS);
    if (kept.length > 0) this.turnedDown.set(person, kept);
    else this.turnedDown.delete(person);
    for (const t of same) t.told();
  }

  /** Take back a claim whose turn never reached the agent, so another
   *  page's copy of it can. */
  release(person: string, owner: object, span: HeardSpan): void {
    const list = this.passed.get(person);
    if (!list) return;
    const kept = list.filter(
      (p) => !(p.owner === owner && p.span.from === span.from && p.span.to === span.to),
    );
    if (kept.length > 0) this.passed.set(person, kept);
    else this.passed.delete(person);
  }

  /** `owner`'s socket closed: an echo needs two sockets open at once. */
  forget(owner: object): void {
    for (const map of [this.passed, this.turnedDown] as Array<Map<string, Passed[]>>) {
      for (const [person, list] of map) {
        const kept = list.filter((p) => p.owner !== owner);
        if (kept.length > 0) map.set(person, kept);
        else map.delete(person);
      }
    }
  }
}
