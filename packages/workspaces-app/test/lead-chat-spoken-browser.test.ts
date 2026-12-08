/**
 * The lead's spoken reply shows its words like a typed one, with a steady
 * speaker mark, and the chat holds no control to show or hide words. Both
 * answers reach an already-open chat without a reload, and the mark moves no
 * text. At 1180x820 and 430x932. `lead-chat-spoken-browser-driver.ts` drives
 * a real server and the real bundles; these cases assert on its JSON.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
// Types only: importing a value would run the driver in this process.
import type { SpokenRun } from './lead-chat-spoken-browser-driver.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

const DRIVER = join(import.meta.dirname, 'lead-chat-spoken-browser-driver.ts');
/** One bundle build, two launches, two page loads. */
const SUITE_MS = 170_000;
const SPAWN_MS = 160_000;

let run: SpokenRun | null = null;
const result = (): SpokenRun => {
  if (!run) throw new Error('the driver printed nothing');
  return run;
};

describe.skipIf(CHROME === null)('the lead’s spoken reply, in the chat', () => {
  beforeAll(() => {
    const r = spawnSync('bun', [DRIVER], { encoding: 'utf8', timeout: SPAWN_MS });
    expect(r.status, r.stderr).toBe(0);
    run = JSON.parse(r.stdout.trim().split('\n').pop() ?? '') as SpokenRun;
  }, SUITE_MS);

  it('runs at both sizes', () => {
    expect(result().widths.map((w) => w.width)).toEqual([1180, 430]);
  });

  it('has no control that shows or hides words', () => {
    for (const w of result().widths) expect(w.toggles, String(w.width)).toBe(0);
  });

  it('shows a spoken reply’s full words with one steady speaker mark', () => {
    for (const w of result().widths) {
      const at = String(w.width);
      expect(w.spoken?.text, at).toContain(`Two tasks are left on Riverbend, at ${w.width}.`);
      expect(w.spoken?.marks, at).toBe(1);
      expect(w.spoken?.markLabel, at).toBe('spoken aloud');
      expect(w.spoken?.markBox, at).toEqual({ width: 12, height: 12 });
      expect(w.spoken?.markAnimations, at).toBe(0);
    }
  });

  it('shows a typed reply with no speaker mark', () => {
    for (const w of result().widths) {
      const at = String(w.width);
      expect(w.typed?.text, at).toContain(`The Saltmarsh deploy is green, at ${w.width}.`);
      expect(w.typed?.marks, at).toBe(0);
    }
  });

  it('puts the words in the same place with or without the mark', () => {
    for (const w of result().widths) {
      const at = String(w.width);
      expect(w.spoken?.whoHeight, at).toBe(w.typed?.whoHeight);
      expect(w.spoken?.textOffset, at).toBe(w.typed?.textOffset);
      expect(w.spoken?.textLeft, at).toBe(w.typed?.textLeft);
    }
  });

  it('draws both answers on the open page within a second, with no reload', () => {
    for (const w of result().widths) {
      const at = String(w.width);
      expect(w.spokenLive, at).toBe(true);
      expect(w.typedLive, at).toBe(true);
      expect(w.samePage, at).toBe(true);
    }
  });
});
