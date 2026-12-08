/**
 * The instructions a tick sends: the shipped words, and the one cut a
 * meeting's shape makes to them. The rest of what a tick asks the model —
 * the delta, the doc as blocks, the cache order — is
 * `notes-prompt-build.test.ts`.
 *
 * All fixtures are synthetic. The repo is public.
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildNotesPrompt } from '../src/notes-prompt-build.ts';
import {
  DEFAULT_NOTES_INSTRUCTIONS,
  NOTES_SOLO_HEADING,
  withoutSoloRules,
} from '../src/notes-prompt-store.ts';
import { MAX_BULLET_WORDS, MAX_FLAT_RUN_BULLETS } from '../src/notes-quality.ts';
import { input } from './notes-compose-input.ts';

/**
 * The shipped words are Bryan's "Simplified Technical English, short" draft
 * (2026-09-11), plus the rules added since. The fixture is a copy of the
 * shipped section; the only other differences allowed are the two numbers the
 * code interpolates, and both read as the draft's own today.
 *
 * RULES ADDED to the draft, and the fixture carries them:
 * - A reason stays in the note of its point ("X, because Y"). It began as "a
 *   reason is a note of its own", after twenty-six of thirty-one misses over
 *   four reruns were an "X because Y" line whose Y reached no note; it moved
 *   back into the point when the synthetic dictation of
 *   `scripts/notes-fidelity-dictation.ts` kept 5 of 9 reasons with their
 *   point under the old wording and 9 of 9 under the new.
 * - "Dictated layout", the ask line and the meaning rule in Accuracy, scored
 *   by the same eval (`bun run notes:fidelity`).
 * - "Do not note a request to Claude" (2026-10-03), Bryan's rule after his
 *   second real meeting. Not yet measured by the notes eval: it is his
 *   instruction, and Claude's own minute replaces what it drops.
 * - "Never write that a point is unfinished" (2026-10-28), after replays of
 *   four recorded meetings left about one note in eight saying its point was
 *   not finished yet. Measured by `bun run notes:replay` on those meetings;
 *   `notes-pending-clauses.ts` is the deterministic backstop.
 * - "Keep the specifics a point turns on" (2026-10-28), after the same
 *   replays judged about one idea in six lost, most of them present in the
 *   notes without the name, number or done-or-pending state the idea turned
 *   on. Measured by `bun run notes:replay` on those meetings.
 * - "Keep every item of the list" and "a request about how the meeting runs
 *   is an ask" (2026-10-28), after a reading of the ideas still judged lost
 *   found a three-part definition kept as two parts, and requests to skip
 *   ahead or to push back dropped as talk about the call. Measured by
 *   `bun run notes:replay` on the same meetings.
 * - "Write the new part" of a continuing point, "nest a note only under a
 *   lead it is part of", and "spell a name as the title spells it", "keep who
 *   does what" and "write a reason only when the speaker gave it" in Accuracy
 *   (2026-12-08), after one solo huddle and one two-person meeting needed
 *   their notes rewritten by hand. Measured by `bun run notes:huddle` on an
 *   invented huddle of each shape; each has a deterministic backstop named in
 *   `docs/architecture/meeting-assistant.md`.
 * - `### One speaker` (2026-12-08), sent to a solo meeting only: write in the
 *   speaker's own voice, and carry out a request to the note-taker rather
 *   than noting it. Measured by the same eval: own voice 0 of 3 runs before,
 *   3 of 3 after.
 * A further rule goes in the same way: change both copies, and say here what
 * it was measured against.
 */
describe('the shipped notes prompt', () => {
  it('is the Simplified Technical English draft, word for word', () => {
    const draft = readFileSync(
      join(import.meta.dir, 'fixtures', 'notes-prompt-ste-short.md'),
      'utf8',
    ).trim();
    expect(MAX_BULLET_WORDS).toBe(20);
    expect(MAX_FLAT_RUN_BULLETS).toBe(4);
    expect(DEFAULT_NOTES_INSTRUCTIONS).toBe(draft);
  });
});

/**
 * A meeting with one voice in it is shown transcript lines carrying no name,
 * and used to be sent instructions demanding a speaker tag on every note —
 * with "Speaker B" spelled out as what such a name looks like. A model asked
 * for a name it has not been given supplies one, which is how a solo huddle
 * came out written as a conversation between Speaker A and Speaker B.
 *
 * The cut is the whole `### Speakers and links` section, found by its
 * HEADING. It used to be a list of exact sentences, so rewording one on the
 * settings page silently put the rule back into every solo meeting.
 */
describe('a solo meeting drops the speakers section, by its heading', () => {
  const solo = { ...input, multiSpeaker: false };
  const multi = { ...input, multiSpeaker: true };
  /** The shipped prompt with the speakers section reworded end to end, and a
   *  section after it — the cut has to stop at the next heading. */
  const reworded = DEFAULT_NOTES_INSTRUCTIONS.replace(
    /### Speakers and links[\s\S]*$/,
    [
      '###   speakers AND links',
      '',
      '- Say who made each point, written as [@Speaker C](speaker:C) at the front.',
      '- Link a board task the first time it comes up.',
      '',
      '### Closing',
      '',
      '- End each topic with its owner.',
    ].join('\n'),
  );

  it('sends no speakers section, and no spelling for a name', () => {
    const { system } = buildNotesPrompt(solo);
    expect(system).not.toContain('### Speakers and links');
    expect(system).not.toContain('Speaker B');
    expect(system).not.toContain('speaker:LABEL');
  });

  it('drops the section even when every line of it has been reworded', () => {
    const { system } = buildNotesPrompt(solo, reworded);
    expect(system).not.toMatch(/speakers and links/i);
    expect(system).not.toContain('[@Speaker C](speaker:C)');
    expect(system).not.toContain('Link a board task');
    // Up to the next heading, and no further.
    expect(system).toContain('### Closing\n\n- End each topic with its owner.');
  });

  it('keeps every section that is not about who spoke', () => {
    const { system } = buildNotesPrompt(solo);
    for (const heading of ['Input', 'Output Format', 'Edits', 'Notes', 'Grouping', 'Accuracy']) {
      expect(system).toContain(`### ${heading}\n`);
    }
    expect(system).toContain('Edit only blocks marked "yours".');
    expect(system).toContain('Each note is one markdown list item.');
  });

  it('a multi-speaker tick keeps the section, byte for byte', () => {
    // The positive control. A gate that removed the section from every
    // prompt would pass the assertions above and silently stop the notes
    // ever saying who decided anything.
    const both = buildNotesPrompt(multi).system;
    expect(both).toContain('### Speakers and links');
    expect(both).toContain('[@Name](speaker:LABEL)');
    expect(both).toBe(withoutSoloRules(DEFAULT_NOTES_INSTRUCTIONS));
    expect(both).toBe(buildNotesPrompt(input).system);
  });

  it('a multi-speaker tick keeps a reworded section too', () => {
    expect(buildNotesPrompt(multi, reworded).system).toBe(reworded);
  });
});

/**
 * The other half of the same cut: `### One speaker` tells a solo note-taker to
 * write in the speaker's own voice and to carry out what the speaker asks of
 * the notes. A meeting of several people is never sent it: "their own voice"
 * is wrong the moment there are two of them.
 */
describe('only a solo meeting is sent the one-speaker section', () => {
  const heading = `### ${NOTES_SOLO_HEADING}`;

  it('a solo tick carries it, and its own-voice and request rules', () => {
    const { system } = buildNotesPrompt({ ...input, multiSpeaker: false });
    expect(system).toContain(heading);
    expect(system).toContain('in their own voice');
    expect(system).toContain('Never write the request as a note.');
  });

  it('a tick of several voices, or one that does not say, does not', () => {
    for (const multiSpeaker of [true, undefined]) {
      const { system } = buildNotesPrompt({ ...input, multiSpeaker });
      expect(system).not.toContain(heading);
      expect(system).not.toContain('in their own voice');
      // Everything else is still there.
      expect(system).toContain('### Accuracy\n');
    }
  });
});
