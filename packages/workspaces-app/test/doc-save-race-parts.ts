/**
 * Which part of the doc-save-race run a driver process plays. All of it in
 * one process took 69-78s on CI and set the slowest browser shard's time by
 * itself; split into parts, the shards run them side by side.
 *
 * Each try is its own race: cut, type, reload, back online, count the words
 * in the file. So the five tries are divided between the parts, and each
 * part's test asserts that every one of ITS tries landed inside the save
 * window. Every part cuts the network once more after the last try, which
 * `probesOffline` counts; only `identity` checks that a session answering as
 * somebody else clears the copy.
 * No single run plays more than two tries in a row; one used to play three.
 *
 * A module of its own so `doc-save-race-parts.test.ts` can read it without
 * running the driver, whose top level starts a run. Each part has a test file,
 * `doc-save-race-<part>-browser.test.ts`; that test fails for a part added
 * here without one, for tries that no longer add up to the total, and for an
 * identity check played by no part or by two.
 */

/** Tries inside the window across all parts: what one file used to need. */
export const DOC_SAVE_RACE_TOTAL_TRIES = 5;

export const DOC_SAVE_RACE_PARTS = {
  tries: { tries: 2, identity: false },
  more: { tries: 2, identity: false },
  identity: { tries: 1, identity: true },
} as const satisfies Record<string, { tries: number; identity: boolean }>;

export type DocSaveRacePart = keyof typeof DOC_SAVE_RACE_PARTS;

export const DOC_SAVE_RACE_PART_NAMES: readonly DocSaveRacePart[] = Object.keys(
  DOC_SAVE_RACE_PARTS,
) as DocSaveRacePart[];

export const isDocSaveRacePart = (v: string | undefined): v is DocSaveRacePart =>
  (DOC_SAVE_RACE_PART_NAMES as readonly string[]).includes(v ?? '');
