/**
 * A tap on an embed far down a doc makes it answer to the pointer and leaves
 * the doc where it was, with an on-screen keyboard ready to open. Read off
 * the real doc page in a real browser against a real server, by mouse at
 * 1180x820 and by touch at 430x932.
 *
 * The embed's width is `doc-wide-embed-browser.test.ts`; the two are separate
 * files so CI's shards can run them side by side.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
import type { EmbedTapReading } from './doc-wide-embed-browser-driver.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

/** A doc bundle build, one launch and five tabs. */
const SUITE_MS = 200_000;
const SPAWN_MS = 180_000;
const CASE_MS = 60_000;

let r: EmbedTapReading;

describe.skipIf(CHROME === null)('a tap on an embed in a long doc', () => {
  beforeAll(() => {
    const driver = join(import.meta.dirname, 'doc-wide-embed-browser-driver.ts');
    const run = spawnSync('bun', [driver, 'taps'], { encoding: 'utf8', timeout: SPAWN_MS });
    expect(run.status, run.stderr).toBe(0);
    r = JSON.parse(run.stdout.trim().split('\n').at(-1) ?? '') as EmbedTapReading;
  }, SUITE_MS);

  it(
    'a tap on an embed activates it and leaves the doc where it was',
    () => {
      // The control: this page can take focus from a tap, and does on prose.
      expect(r.proseTap.docFocused, JSON.stringify(r.proseTap)).toBe(true);
      for (const [name, tap] of Object.entries(r.taps)) {
        const seen = `${name} ${JSON.stringify(tap)}`;
        expect(tap.before, seen).toBeGreaterThan(400);
        expect(tap.active, seen).toBe(true);
        expect(tap.after, seen).toBe(tap.before);
        expect(tap.docFocused, seen).toBe(false);
      }
    },
    CASE_MS,
  );
});
