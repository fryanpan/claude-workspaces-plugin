/**
 * `createdOnBoard` and `bornForRecord`: which docs the Library's Recently
 * Created lists, and when a file's birth time may stand in for git.
 *
 * All fixtures synthetic.
 */
import { describe, expect, it } from 'bun:test';
import { BORN_FOR_RECORD_MS, bornForRecord, createdOnBoard } from '../src/library-lister.ts';

const RECORD = 1_800_000_000_000;

describe('bornForRecord', () => {
  it('holds for a file born seconds before its record: written, then bound', () => {
    expect(bornForRecord(RECORD, RECORD - 7_000, RECORD - 7_000)).toBe(true);
    expect(bornForRecord(RECORD, RECORD - BORN_FOR_RECORD_MS, RECORD - BORN_FOR_RECORD_MS)).toBe(
      true,
    );
  });

  it('fails for a file born well before its record', () => {
    expect(
      bornForRecord(RECORD, RECORD - BORN_FOR_RECORD_MS - 1, RECORD - BORN_FOR_RECORD_MS - 1),
    ).toBe(false);
    expect(
      bornForRecord(RECORD, RECORD - 30 * 24 * 60 * 60 * 1000, RECORD - 30 * 24 * 60 * 60 * 1000),
    ).toBe(false);
  });

  it('fails for a file born after its record: a later pull or save wrote it', () => {
    expect(bornForRecord(RECORD, RECORD + 60_000, RECORD + 60_000)).toBe(false);
  });

  it('fails for a change time standing in for a birth after a later chmod', () => {
    expect(bornForRecord(RECORD, RECORD - 1_000, RECORD - 30 * 24 * 60 * 60 * 1000)).toBe(false);
  });

  it('fails where the filesystem reports no birth time', () => {
    expect(bornForRecord(RECORD, 0, 0)).toBe(false);
    expect(bornForRecord(RECORD, Number.NaN, Number.NaN)).toBe(false);
  });
});

describe('createdOnBoard', () => {
  const bound = { createdAt: RECORD, sourceUrl: '/repo/docs/quay-plan.md' };

  it('dates a doc with no file, and one whose file the board wrote', () => {
    expect(createdOnBoard({ createdAt: RECORD })).toBe(RECORD);
    expect(createdOnBoard({ ...bound, seededFromFile: false })).toBe(RECORD);
  });

  it('gives none to a doc that bound an existing file, unless it was born for the record', () => {
    expect(createdOnBoard({ ...bound, seededFromFile: true })).toBeUndefined();
    expect(createdOnBoard({ ...bound, seededFromFile: true }, false)).toBeUndefined();
    expect(createdOnBoard({ ...bound, seededFromFile: true }, true)).toBe(RECORD);
  });

  it('never dates a legacy doc, which cannot say how it was bound', () => {
    expect(createdOnBoard(bound, true)).toBeUndefined();
  });
});
