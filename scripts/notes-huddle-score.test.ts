/**
 * The huddle readings, driven over notes the shipped note-taker wrote on the
 * invented huddles of `notes-huddle-fixtures.ts` before the change and after
 * it (one run of each, copied from `bun run notes:huddle --notes-out`; one
 * invented first name in the before notes is replaced by "the speaker").
 *
 * The live composer's scores are `bun run notes:huddle`, which costs money
 * and so is not a test. This file holds the scorer to its verdicts: every
 * reading the before notes failed on is failed here, every one the after
 * notes passed is passed, and the two readings no run reproduced (1 and 5)
 * are each failed by a note made to carry the fault.
 *
 * All notes are invented. The repo is public.
 */
import { describe, expect, it } from 'vitest';
import { clausesKept, headingOnly, scorePair, scoreSolo } from './notes-huddle-score.ts';

const SOLO_BEFORE = [
  '## Decisions and follow-ups',
  '',
  '- **Action:** The speaker emails Harborlight about the fee waiver by Friday, copying the Salt Marsh office',
  '',
  '## Saltmarsh permit renewal',
  '',
  "- Quick huddle on the permit renewal, ahead of tomorrow's call.",
  '- Salt Marsh office requires a new site survey before renewal',
  "  - Riverbend's crew conducts the site survey",
  '  - Speaker signs off only after Riverbend sends the survey',
  "- Riverbend's crew waits on the access permit before starting",
  '  - Inspector wants photos of the north gate',
  '  - Fence repair waits until summer',
  '- Filing date moves to March',
  '  - Old forms stay valid until April',
  '  - No late fee this year, which matters for small farms',
  '  - Council meets on the ninth; waiver must be in before then',
  '',
  '## Next steps',
  '',
  '- Keep action items in their own list at the end of the doc',
].join('\n');

const SOLO_AFTER = [
  '## Decisions and follow-ups',
  '',
  '- **Decision:** I sign off on the survey once Riverbend sends it to me',
  '',
  '## Saltmarsh permit renewal',
  '',
  "- Quick huddle on the Saltmarsh permit renewal before tomorrow's call.",
  '- Saltmarsh office wants a new site survey before renewing the permit',
  "  - Riverbend's crew does the site survey",
  '- Riverbend is waiting on my access permit before their crew can start',
  '  - Fence repair waits until summer',
  '- The inspector wants photos of the north gate',
  '- Filing date moves to March',
  '- Old forms stay valid until April',
  '- No late fee this year, because it matters for the small farms',
  '- Council meets on the ninth, so the waiver must be in before then',
  '',
  '## Next steps',
  '',
  '- I email Harborlight about the fee waiver by Friday',
  '- Saltmarsh office gets a copy of the Harborlight email',
].join('\n');

const PAIR_BEFORE = [
  '## Notes page layout',
  '',
  '- Keep the raw transcript at the bottom of the doc, collapsed by default.',
  '  - [@Bob](speaker:B?t=1) Agrees the raw transcript stays at the bottom, collapsed',
  '  - [@Bob](speaker:B) Remove plan and review buttons from the header, because nobody presses them',
  '  - [@Alice](speaker:A?t=3) Export menu moves to the right side of the toolbar',
  '- **Question:** [@Alice](speaker:A?t=4) Should every bullet show a timestamp?',
  '- [@Bob](speaker:B?t=5) Timestamps stay in the raw transcript only, not in the notes.',
  '',
  '## Summary lists decisions first open questions',
  '',
  '- [@Alice](speaker:A?t=6) Summary at top lists decisions first, then open questions, for scanning',
  '- [@Bob](speaker:B?t=7) Agrees: summary lists decisions first, then open questions',
].join('\n');

const PAIR_AFTER = [
  '## Notes page layout',
  '',
  '- [@Bob](speaker:B?t=2) [@Alice](speaker:A?t=0): Keep the raw transcript at the bottom of the doc, collapsed by default.',
  '- [@Bob](speaker:B?t=2) Remove the plan and review buttons from the header; nobody presses them.',
  '- [@Alice](speaker:A?t=3): Export menu moves to the right side of the toolbar.',
  '- **Question:** [@Alice](speaker:A?t=4) Should every bullet show a timestamp?',
  '  - [@Bob](speaker:B?t=5) Timestamps stay in the raw transcript only, not in the notes.',
  '- [@Alice](speaker:A?t=6) Summary at top lists decisions first, then open questions, for scanning.',
].join('\n');

/** Each reading's verdict, by the number or letter its name starts with. */
function verdicts(
  readings: ReadonlyArray<{ fault: string; ok: boolean }>,
): Record<string, boolean> {
  return Object.fromEntries(readings.map((r) => [r.fault.split(' ')[0], r.ok]));
}

describe('the solo readings', () => {
  it('fail the before notes on every fault they carry', () => {
    expect(verdicts(scoreSolo(SOLO_BEFORE))).toEqual({
      '1': true,
      '2': false,
      '3': false,
      '3b': false,
      '4': false,
      '5': true,
      '6': false,
    });
  });

  it('pass the after notes on every reading', () => {
    expect(verdicts(scoreSolo(SOLO_AFTER))).toEqual({
      '1': true,
      '2': true,
      '3': true,
      '3b': true,
      '4': true,
      '5': true,
      '6': true,
    });
  });

  it('fail a point nobody made under the heading that was only asked for', () => {
    const invented = `${SOLO_AFTER}\n- Budget review with the regional planning board next quarter`;
    expect(headingOnly(invented).ok).toBe(false);
  });

  it('fail a long sentence with a clause dropped', () => {
    const dropped = SOLO_AFTER.replace(/^- Old forms stay valid until April\n/m, '');
    expect(clausesKept(dropped).ok).toBe(false);
  });
});

describe('the pair readings', () => {
  it('fail the before notes on nesting, repeating and the untagged first bullet', () => {
    expect(verdicts(scorePair(PAIR_BEFORE))).toEqual({ B1: false, B2: true, B3: false, B4: false });
  });

  it('pass the after notes on every reading', () => {
    expect(verdicts(scorePair(PAIR_AFTER))).toEqual({ B1: true, B2: true, B3: true, B4: true });
  });
});
