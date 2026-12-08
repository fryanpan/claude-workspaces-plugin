/**
 * Which chat row already holds a person's speech over a span
 * (`lead-chat/heard-turns.ts`): another page of the same person over the same
 * seconds, with the slack `OneVoice` allows, and nothing older than a minute.
 */
import { describe, expect, it } from 'bun:test';
import { HeardTurns } from '../src/lead-chat/heard-turns.ts';
import { SAME_VOICE_SLACK_MS } from '../src/spoken-reply/one-voice.ts';

const DOC = {};
const APP = {};
const on = (page: object, from: number, to: number) => ({ span: { from, to }, page });

describe('HeardTurns', () => {
  it('finds another page’s row for the same person over the same seconds', () => {
    const h = new HeardTurns();
    h.keep('alice', 'm-1', on(DOC, 0, 2_000), false);
    expect(h.same('alice', on(APP, 300, 2_400))).toEqual({ messageId: 'm-1', sent: false });
    expect(h.same('alice', on(APP, 2_000 + SAME_VOICE_SLACK_MS - 1, 5_000))?.messageId).toBe('m-1');
    expect(h.same('alice', on(APP, 2_000 + SAME_VOICE_SLACK_MS, 5_000))).toBeUndefined();
    expect(h.same('bob', on(APP, 300, 2_400))).toBeUndefined();
    // The page that wrote the row: its own next turn, never a copy.
    expect(h.same('alice', on(DOC, 300, 2_400))).toBeUndefined();
  });

  it('a row kept again takes its new state, and an old row is forgotten', () => {
    const h = new HeardTurns();
    h.keep('alice', 'm-1', on(DOC, 0, 2_000), false);
    h.keep('alice', 'm-1', on(DOC, 100, 2_100), true);
    expect(h.same('alice', on(APP, 0, 2_000))).toEqual({ messageId: 'm-1', sent: true });
    expect(h.same('alice', on(APP, 70_000, 71_000))).toBeUndefined();
    // Gone, not just out of range: a later overlapping span cannot reach it.
    expect(h.same('alice', on(APP, 0, 2_000))).toBeUndefined();
  });
});
