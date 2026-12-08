/**
 * Which chat row already holds a person's speech over a span
 * (`lead-chat/heard-turns.ts`): the same person over the same seconds, with
 * the slack `OneVoice` allows, and nothing older than a minute.
 */
import { describe, expect, it } from 'bun:test';
import { HeardTurns } from '../src/lead-chat/heard-turns.ts';
import { SAME_VOICE_SLACK_MS } from '../src/spoken-reply/one-voice.ts';

describe('HeardTurns', () => {
  it('finds the row for the same person over the same seconds', () => {
    const h = new HeardTurns();
    h.keep('alice', 'm-1', { from: 0, to: 2_000 }, false);
    expect(h.same('alice', { from: 300, to: 2_400 })).toEqual({ messageId: 'm-1', sent: false });
    expect(h.same('alice', { from: 2_000 + SAME_VOICE_SLACK_MS - 1, to: 5_000 })?.messageId).toBe(
      'm-1',
    );
    expect(h.same('alice', { from: 2_000 + SAME_VOICE_SLACK_MS, to: 5_000 })).toBeUndefined();
    expect(h.same('bob', { from: 300, to: 2_400 })).toBeUndefined();
  });

  it('a row kept again takes its new state, and an old row is forgotten', () => {
    const h = new HeardTurns();
    h.keep('alice', 'm-1', { from: 0, to: 2_000 }, false);
    h.keep('alice', 'm-1', { from: 100, to: 2_100 }, true);
    expect(h.same('alice', { from: 0, to: 2_000 })).toEqual({ messageId: 'm-1', sent: true });
    expect(h.same('alice', { from: 70_000, to: 71_000 })).toBeUndefined();
    // Gone, not just out of range: a later overlapping span cannot reach it.
    expect(h.same('alice', { from: 0, to: 2_000 })).toBeUndefined();
  });
});
