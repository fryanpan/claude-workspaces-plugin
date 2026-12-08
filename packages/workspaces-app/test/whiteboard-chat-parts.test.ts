/**
 * Every part of the whiteboard-chat run has its own browser test file, and no
 * such file names a part the driver does not know. Without this, a part
 * added to `WHITEBOARD_CHAT_PARTS` would run in no test and nothing would
 * fail.
 */
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  WHITEBOARD_CHAT_PARTS,
  WHITEBOARD_CHAT_PART_NAMES,
  WHITEBOARD_CHAT_PHASES,
  isWhiteboardChatPart,
} from './whiteboard-chat-parts.ts';

const DIR = import.meta.dirname;
const FILE = /^whiteboard-chat-(.+)-browser\.test\.ts$/;

describe('whiteboard-chat parts and their test files', () => {
  it.each(WHITEBOARD_CHAT_PART_NAMES)('%s has a browser test file', (part) => {
    expect(existsSync(join(DIR, `whiteboard-chat-${part}-browser.test.ts`))).toBe(true);
  });

  it('has no whiteboard-chat test file for a part the driver does not know', () => {
    const named = readdirSync(DIR)
      .map((f) => FILE.exec(f)?.[1])
      .filter((p): p is string => p !== undefined);
    expect(named.filter((p) => !isWhiteboardChatPart(p))).toEqual([]);
  });

  it('plays every phase exactly once across the parts', () => {
    const phases = Object.values(WHITEBOARD_CHAT_PARTS).flatMap((p) => [...p]);
    expect([...phases].sort()).toEqual([...WHITEBOARD_CHAT_PHASES].sort());
  });
});
