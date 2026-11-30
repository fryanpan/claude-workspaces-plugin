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
 */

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

interface Passed {
  owner: object;
  span: HeardSpan;
}

export class OneVoice {
  private passed = new Map<string, Passed[]>();

  /**
   * Whether `owner`'s turn, heard over `span`, may be passed on: true and
   * recorded when no other socket under `person` passed on a turn heard over
   * the same time; false when one did.
   */
  claim(person: string, owner: object, span: HeardSpan): boolean {
    const kept = (this.passed.get(person) ?? []).filter((p) => p.span.to > span.from - KEEP_MS);
    const echo = kept.some(
      (p) =>
        p.owner !== owner &&
        p.span.from - SAME_VOICE_SLACK_MS < span.to &&
        span.from < p.span.to + SAME_VOICE_SLACK_MS,
    );
    if (!echo) kept.push({ owner, span: { from: span.from, to: span.to } });
    if (kept.length > 0) this.passed.set(person, kept);
    else this.passed.delete(person);
    return !echo;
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
    for (const [person, list] of this.passed) {
      const kept = list.filter((p) => p.owner !== owner);
      if (kept.length > 0) this.passed.set(person, kept);
      else this.passed.delete(person);
    }
  }
}
