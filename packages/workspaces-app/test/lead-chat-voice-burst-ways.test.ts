/**
 * Every way the voice-burst driver knows has its own browser test file, and
 * no such file names a way the driver does not know. Without this, a way
 * added to `CHUNK_GAP_MS` would run in no test and nothing would fail.
 */
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BURST_WAYS, isBurstWay } from './lead-chat-voice-burst-ways.ts';

const DIR = import.meta.dirname;
const FILE = /^lead-chat-voice-burst-(.+)-browser\.test\.ts$/;

describe('voice-burst ways and their test files', () => {
  it.each(BURST_WAYS)('%s has a browser test file', (way) => {
    expect(existsSync(join(DIR, `lead-chat-voice-burst-${way}-browser.test.ts`))).toBe(true);
  });

  it('has no burst test file for a way the driver does not know', () => {
    const named = readdirSync(DIR)
      .map((f) => FILE.exec(f)?.[1])
      .filter((w): w is string => w !== undefined);
    expect(named.filter((w) => !isBurstWay(w))).toEqual([]);
    expect(named.length).toBe(BURST_WAYS.length);
  });
});
