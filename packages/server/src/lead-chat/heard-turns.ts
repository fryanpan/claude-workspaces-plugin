/**
 * The chat rows of spoken turns, by when each was heard, so one sentence
 * heard by two of a person's pages is one row.
 *
 * Each page's socket judges its own copy of the sentence (`addressed.ts`).
 * One page can send it to the lead while the other's judge turns it down: the
 * page that is not sending has no conversation of its own to show the judge,
 * because every turn it heard was the other page's (`one-voice.ts`), so a
 * short reply like "yes, go ahead" reads to it as room talk. Its
 * "not for the agent" row then sat beside the row that was sent and answered.
 * Here the two copies meet: the row that was sent wins, whichever page wrote
 * first. The test for "same sentence" is the one `OneVoice` uses: the same
 * person, over the same seconds.
 */
import type { HeardBy } from '../spoken-reply/agent-conversation.ts';
import { type HeardSpan, SAME_VOICE_SLACK_MS } from '../spoken-reply/one-voice.ts';

/** How long a row is remembered after its last word, as `OneVoice` does. */
const KEEP_MS = 60_000;

interface HeardRow {
  messageId: string;
  span: HeardSpan;
  page: object;
  sent: boolean;
}

export class HeardTurns {
  private rows = new Map<string, HeardRow[]>();

  /** The row another page already wrote for speech `person` made over the
   *  same time, if any. A page's own turns are never one sentence. */
  same(person: string, { span, page }: HeardBy): { messageId: string; sent: boolean } | undefined {
    const kept = (this.rows.get(person) ?? []).filter((r) => r.span.to > span.from - KEEP_MS);
    if (kept.length > 0) this.rows.set(person, kept);
    else this.rows.delete(person);
    const hit = kept.find(
      (r) =>
        r.page !== page &&
        r.span.from - SAME_VOICE_SLACK_MS < span.to &&
        span.from < r.span.to + SAME_VOICE_SLACK_MS,
    );
    return hit ? { messageId: hit.messageId, sent: hit.sent } : undefined;
  }

  /** Row `messageId` now holds `person`'s speech, heard over `span` on `page`. */
  keep(person: string, messageId: string, { span, page }: HeardBy, sent: boolean): void {
    const kept = (this.rows.get(person) ?? []).filter((r) => r.messageId !== messageId);
    kept.push({ messageId, span: { from: span.from, to: span.to }, page, sent });
    this.rows.set(person, kept);
  }
}
