/**
 * Every part of the follow-voice run has its own browser test file, and no
 * such file names a part the driver does not know. Without this, a part
 * added to `FOLLOW_VOICE_PARTS` would run in no test and nothing would fail.
 */
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  FOLLOW_VOICE_PARTS,
  FOLLOW_VOICE_PART_NAMES,
  isFollowVoicePart,
} from './follow-voice-parts.ts';

const DIR = import.meta.dirname;
const FILE = /^follow-voice-(.+)-browser\.test\.ts$/;

describe('follow-voice parts and their test files', () => {
  it.each(FOLLOW_VOICE_PART_NAMES)('%s has a browser test file', (part) => {
    expect(existsSync(join(DIR, `follow-voice-${part}-browser.test.ts`))).toBe(true);
  });

  it('has no follow-voice test file for a part the driver does not know', () => {
    const named = readdirSync(DIR)
      .map((f) => FILE.exec(f)?.[1])
      .filter((p): p is string => p !== undefined);
    expect(named.filter((p) => !isFollowVoicePart(p))).toEqual([]);
    expect(named.length).toBe(FOLLOW_VOICE_PART_NAMES.length);
  });

  it('plays every place exactly once across the parts, and the handover once', () => {
    const places = Object.values(FOLLOW_VOICE_PARTS).flatMap((p) => [...p.places]);
    expect([...places].sort()).toEqual(
      [
        'board tab',
        'doc section',
        'goal panel',
        'library list',
        'mock section',
        'settings pane',
        'task activity tab',
        'task panel',
        'task thread',
      ].sort(),
    );
    expect(Object.values(FOLLOW_VOICE_PARTS).filter((p) => p.handover)).toHaveLength(1);
  });
});
