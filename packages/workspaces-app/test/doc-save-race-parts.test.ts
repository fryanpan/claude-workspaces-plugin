/**
 * Every part of the doc-save-race run has its own browser test file, no such
 * file names a part the driver does not know, and the parts' tries still add
 * up to the five one file used to need. Without this, a part added to
 * `DOC_SAVE_RACE_PARTS` would run in no test and nothing would fail.
 */
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DOC_SAVE_RACE_PARTS,
  DOC_SAVE_RACE_PART_NAMES,
  DOC_SAVE_RACE_TOTAL_TRIES,
  isDocSaveRacePart,
} from './doc-save-race-parts.ts';

const DIR = import.meta.dirname;
const FILE = /^doc-save-race-(.+)-browser\.test\.ts$/;

describe('doc-save-race parts and their test files', () => {
  it.each(DOC_SAVE_RACE_PART_NAMES)('%s has a browser test file', (part) => {
    expect(existsSync(join(DIR, `doc-save-race-${part}-browser.test.ts`))).toBe(true);
  });

  it('has no doc-save-race test file for a part the driver does not know', () => {
    const named = readdirSync(DIR)
      .map((f) => FILE.exec(f)?.[1])
      .filter((p): p is string => p !== undefined);
    expect(named.filter((p) => !isDocSaveRacePart(p))).toEqual([]);
  });

  it('runs every try across the parts, and the identity check once', () => {
    const parts = Object.values(DOC_SAVE_RACE_PARTS);
    expect(parts.reduce((n, p) => n + p.tries, 0)).toBe(DOC_SAVE_RACE_TOTAL_TRIES);
    expect(parts.every((p) => p.tries > 0)).toBe(true);
    expect(parts.filter((p) => p.identity)).toHaveLength(1);
  });
});
