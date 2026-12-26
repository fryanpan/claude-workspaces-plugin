/**
 * A doc's file changes while a person types in the doc: the page says their
 * edit was kept and the file's version was saved, without moving the text,
 * the caret or the focus, and goes away when dismissed.
 * `file-conflict-browser-driver.ts` does it in headless Chromium against a
 * real server and the real doc bundle; these cases assert on what it prints.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
import type { ConflictReading } from './file-conflict-browser-reading.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

/** A doc bundle build, one launch, two page loads and four conflicts. */
const SUITE_MS = 200_000;
const SPAWN_MS = 180_000;
const CASE_MS = 60_000;

let readings: ConflictReading[] = [];

describe.skipIf(CHROME === null)('a doc whose file changes while a person types', () => {
  beforeAll(() => {
    const run = spawnSync('bun', [join(import.meta.dirname, 'file-conflict-browser-driver.ts')], {
      encoding: 'utf8',
      timeout: SPAWN_MS,
    });
    expect(run.status, run.stderr).toBe(0);
    readings = JSON.parse(run.stdout.trim().split('\n').at(-1) ?? '') as ConflictReading[];
  }, SUITE_MS);

  it(
    'says so on the open page, at both sizes',
    () => {
      expect(readings.map((r) => [r.width, r.caretIn])).toEqual([
        [1180, 'middle'],
        [1180, 'bottom'],
        [430, 'middle'],
        [430, 'bottom'],
      ]);
      for (const r of readings) {
        const at = `${r.width} ${r.caretIn}`;
        expect(r.before, at).toBe(false);
        expect(r.words, at).toContain('file changed');
        expect(r.words, at).toContain('backup');
        // Nothing about where the file or its backup is.
        expect(r.words, at).not.toContain('ferry-notes');
        expect(r.words, at).not.toContain('/');
        expect(r.fileKeptEdit, at).toBe(true);
      }
    },
    CASE_MS,
  );

  it(
    'leaves the text, the caret and the focus where they were, and the line in view',
    () => {
      for (const r of readings) {
        const at = `${r.width} ${r.caretIn}`;
        expect(r.still.before.inEditor, at).toBe(true);
        expect(r.still.after, at).toEqual(r.still.before);
        expect(r.coversLine, at).toBe(false);
        expect(r.inWindow, at).toBe(true);
        expect(r.typedOn, at).toBe(true);
      }
    },
    CASE_MS,
  );

  it(
    'moves off a line the caret goes to under it',
    () => {
      for (const r of readings) {
        const at = `${r.width} ${r.caretIn}`;
        expect(r.movedUnder, at).toBe(true);
        expect(r.coversNextLine, at).toBe(false);
      }
    },
    CASE_MS,
  );

  it(
    'goes away when dismissed, and typing goes on',
    () => {
      for (const r of readings) {
        const at = `${r.width} ${r.caretIn}`;
        expect(r.dismissed, at).toBe(true);
        expect(r.typedAfterDismiss, at).toBe(true);
      }
    },
    CASE_MS,
  );
});
