/**
 * A comment that is slow to send, in a real browser against a real server, at
 * 1180x820 and 430x932: the reader goes on to another comment, and each is
 * stored once, on the element it was typed on.
 *
 * On a phone, one comment reached the server as three, on three elements: a
 * tap elsewhere while it posted carried its words into the next composer.
 *
 * `comment-sends-driver.ts` holds, releases and fails the sends; this file
 * asserts on what it measured. The wait before a second send is pinned with an
 * injected clock in `widget-send-once.test.ts`.
 *
 * audit: no-text — the driver measures a running browser and server.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
import type { Reading } from './comment-sends-driver.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

const DRIVER = join(import.meta.dirname, 'comment-sends-driver.ts');
const SUITE_MS = 240_000;
const SPAWN_MS = 230_000;
const WORDS = 'Saltmarsh ferry should be first';
const OTHER = 'Riverbend opens at ten now';

let r: Reading | null = null;

describe.skipIf(CHROME === null)('a comment that is slow to send', () => {
  beforeAll(() => {
    const out = spawnSync('bun', [DRIVER], {
      encoding: 'utf8',
      timeout: SPAWN_MS,
      env: process.env,
    });
    expect(out.status, out.stderr).toBe(0);
    r = JSON.parse(out.stdout.trim().split('\n').pop() ?? '') as Reading;
  }, SUITE_MS);

  for (const width of ['1180', '430']) {
    const run = () => {
      const got = r?.runs[width];
      if (!got) throw new Error(`the driver printed no run at ${width}`);
      return got;
    };

    it(`at ${width}, another comment started while it sends opens an empty box, and the comment lands once where it was typed`, () => {
      const { box, kept, landed, both } = run().elsewhere;
      expect(box, 'the box the tap opened').toBe('');
      expect(landed).toEqual([[WORDS, 'title']]);
      expect(kept, 'the second comment, still being written').toBe(OTHER);
      expect(both).toEqual([
        [OTHER, 'lede'],
        [WORDS, 'title'],
      ]);
    });

    it(`at ${width}, a send nobody answers is sent again, and both arriving store one comment`, () => {
      const { again, stored, closed } = run().unanswered;
      expect(again, 'sent a second time').toBe(true);
      expect(stored).toEqual([[WORDS, 'title']]);
      expect(closed, 'the composer closed').toBe(true);
    });

    it(`at ${width}, a comment that cannot be sent keeps its words and its element, and says so`, () => {
      const { card, open, stored, resent } = run().failed;
      expect(stored, 'CONTROL: nothing reached the server').toEqual([]);
      expect(card?.note).toContain('Not sent');
      expect(card?.on).toBe('Harborlight Ferries');
      expect(open, 'the other comment is left alone').toBe(OTHER);
      expect(resent, 'Post on the card sends it').toEqual([[WORDS, 'title']]);
    });
  }
});
