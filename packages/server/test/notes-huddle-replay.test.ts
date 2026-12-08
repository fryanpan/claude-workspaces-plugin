/**
 * Two meetings replayed tick by tick, with a scripted composer answering the
 * way the shipped note-taker answered on the invented huddles of
 * `scripts/notes-huddle-fixtures.ts`. Each fault the composer commits is one
 * the code after it can decide, so each assertion is about the doc a reader
 * sees, not about the composer.
 *
 * The engine is the scripted one the harness offers. Nothing here calls a
 * paid model; the prompt half is measured by `bun run notes:huddle`.
 *
 * All fixtures are synthetic. The repo is public.
 */
import { describe, expect, test } from 'bun:test';
import { findSpeakerTags, type prose } from '@claude-workspaces/core';
import type { NotesComposeInput } from '../src/meeting-notes.ts';
import { addNotes, createNotesTickHarness } from './notes-tick-harness.ts';

function idOf(input: NotesComposeInput, needle: string): string {
  const found = input.outline.find((e) => e.text.includes(needle));
  if (found === undefined) throw new Error(`no block reading ${needle}`);
  return found.id;
}

/** Each bullet of the notes, with the bullet it sits under. */
function bullets(notes: string): Array<{ text: string; parent: string | undefined }> {
  const out: Array<{ text: string; parent: string | undefined; indent: number }> = [];
  for (const line of notes.split('\n')) {
    const m = line.match(/^(\s*)[-*]\s+(.*)$/);
    if (!m) continue;
    const indent = (m[1] ?? '').length;
    const parent = [...out].reverse().find((b) => b.indent < indent)?.text;
    out.push({ text: m[2] ?? '', parent, indent });
  }
  return out;
}

/** The pair meeting, played once: its notes when it ends. */
async function playPair(): Promise<string> {
  {
    const harness = createNotesTickHarness({
      compose: (input, tick): readonly prose.BlockEdit[] => {
        switch (tick) {
          // Alone so far: the note carries no name, as a solo tick's must.
          case 1:
            return addNotes(input, '- Keep the raw transcript at the bottom, collapsed by default');
          // Bob agrees, and the composer writes the point again.
          case 2:
            return addNotes(
              input,
              '- [@Bob](speaker:B) Agreed: keep the raw transcript at the bottom, collapsed',
            );
          case 3:
            return addNotes(
              input,
              '- [@Bob](speaker:B) Remove the plan and review buttons from the header',
            );
          // An unrelated ask nested under the transcript ask.
          case 4:
            return [
              ...addNotes(input, '- [@Alice](speaker:A) The export menu moves to the right'),
              {
                op: 'nest_blocks',
                leadBlockId: idOf(input, 'raw transcript'),
                blockIds: [idOf(input, 'plan and review buttons')],
              },
            ];
          case 5:
            return addNotes(
              input,
              '- [@Alice](speaker:A) Should the notes show a timestamp on every bullet?',
            );
          case 6:
            return addNotes(
              input,
              '- [@Bob](speaker:B) Timestamps only belong in the raw transcript',
            );
          // The reply made the parent of its question.
          case 7:
            return [
              ...addNotes(
                input,
                '- [@Alice](speaker:A) The summary lists decisions first, then open questions',
              ),
              {
                op: 'nest_blocks',
                leadBlockId: idOf(input, 'Timestamps only belong'),
                blockIds: [idOf(input, 'timestamp on every bullet')],
              },
            ];
          // Bob's "yes" to it, written as a second note.
          case 8:
            return addNotes(
              input,
              '- [@Bob](speaker:B) Summary: decisions first, then the open questions',
            );
          default:
            return [];
        }
      },
    });
    harness.nameSpeaker('A', 'Alice');
    harness.nameSpeaker('B', 'Bob');
    await harness.speak({
      speaker: 'A',
      text: 'I want the raw transcript kept at the bottom, collapsed by default.',
    });
    await harness.speak({ speaker: 'B', text: 'Agreed on the transcript.' });
    await harness.speak({
      speaker: 'B',
      text: 'Separately, remove the plan and review buttons from the header.',
    });
    await harness.speak({
      speaker: 'A',
      text: 'And the export menu moves to the right side of the toolbar.',
    });
    await harness.speak({
      speaker: 'A',
      text: 'Should the notes show a timestamp on every bullet?',
    });
    await harness.speak({
      speaker: 'B',
      text: 'No, timestamps only belong in the raw transcript.',
    });
    await harness.speak({
      speaker: 'A',
      text: 'The summary at the top lists the decisions first and then the open questions.',
    });
    await harness.speak({
      speaker: 'B',
      text: 'Yes, decisions first and then the open questions in that summary.',
    });

    return harness.notes();
  }
}

describe('a two-person meeting replayed with the faults the note-taker made', () => {
  const played = playPair();

  test('every bullet names its voice, and the first names Alice, who said it', async () => {
    const all = bullets(await played);
    for (const b of all) {
      const own = findSpeakerTags(b.text).length > 0;
      const lead = b.parent !== undefined && findSpeakerTags(b.parent).length > 0;
      expect({ bullet: b.text, tagged: own || lead }).toEqual({ bullet: b.text, tagged: true });
    }
    const transcript = all.find((b) => b.text.includes('raw transcript at the bottom'));
    expect(findSpeakerTags(transcript?.text ?? '').map((t) => t.label)).toContain('A');
  });

  test('an unrelated ask is not nested under another', async () => {
    expect(bullets(await played).find((b) => b.text.includes('buttons'))?.parent).toBeUndefined();
  });

  test('a reply is never made the parent of its question', async () => {
    const q = bullets(await played).find((b) => b.text.includes('timestamp on every bullet'));
    expect(q?.parent ?? '').not.toContain('Timestamps only belong');
  });

  test('a point said twice is written once, and carries both voices', async () => {
    const all = bullets(await played);
    expect(all.filter((b) => /decisions first/i.test(b.text))).toHaveLength(1);
    const transcript = all.filter((b) => /raw transcript at the bottom/i.test(b.text));
    expect(transcript).toHaveLength(1);
    expect(
      findSpeakerTags(transcript[0]?.text ?? '')
        .map((t) => t.label)
        .sort(),
    ).toEqual(['A', 'B']);
  });
});

/** The solo huddle, played once: the doc and its headings when it ends. */
async function playSolo(): Promise<{ doc: string; headings: string[] }> {
  {
    const harness = createNotesTickHarness({
      docTitle: 'Saltmarsh permit renewal',
      compose: (input, tick): readonly prose.BlockEdit[] => {
        switch (tick) {
          case 1:
            return addNotes(
              input,
              '- Salt Marsh office wants a new site survey before they renew',
              'Permit renewal',
            );
          // The heading the speaker asked for: the composer did not add it.
          case 2:
            return [];
          // The request written down as content.
          case 3:
            return addNotes(
              input,
              '- Keep the action items in their own list at the end\n- Fence repair waits until summer',
            );
          // The label the speaker asked for.
          case 4:
            return [
              {
                op: 'replace_block',
                blockId: idOf(input, 'site survey'),
                markdown:
                  '- **Decision:** Saltmarsh office wants a new site survey before they renew',
              },
            ];
          // The transcript's spelling, copied.
          case 5:
            return addNotes(input, '- Saul Marsh office gets a copy of the email');
          default:
            return [];
        }
      },
    });
    await harness.speak({
      speaker: 'A',
      text: 'The main thing is the Salt Marsh office wants a new site survey before they renew.',
    });
    await harness.speak({
      speaker: 'A',
      text: 'Add a heading called Next steps at the end, we will fill it in as we go.',
    });
    await harness.speak({
      speaker: 'A',
      text: 'For the notes, keep the action items in their own list at the end. The fence repair waits until summer.',
    });
    await harness.speak({ speaker: 'A', text: 'Claude, write the survey point as a decision.' });
    await harness.speak({
      speaker: 'A',
      text: 'And the Saul Marsh office gets a copy of the email.',
    });
    await harness.end();
    return { doc: harness.markdown(), headings: harness.headings() };
  }
}

describe('a solo huddle replayed with the faults the note-taker made', () => {
  const played = playSolo();

  test('a misheard name is written as the doc title spells it', async () => {
    const { doc } = await played;
    expect(doc).toContain('Saltmarsh office gets a copy');
    expect(doc).not.toMatch(/Salt Marsh|Saul Marsh/);
  });

  test('a heading the speaker asked for is made, and outlasts the meeting', async () => {
    expect((await played).headings).toContain('Next steps');
  });

  test('a request to the note-taker is not a note, and the point beside it is', async () => {
    const { doc } = await played;
    expect(doc).not.toMatch(/action items in their own list/i);
    expect(doc).toContain('Fence repair waits until summer');
  });

  test('a Decision label the speaker asked for stands', async () => {
    expect((await played).doc).toMatch(/\*\*Decision:\*\*\s*Saltmarsh office/);
  });
});

describe('a solo huddle that asks the lead by name', () => {
  // The lead carries out "Claude, file a task…" (meeting-named-ask.test.ts);
  // the note-taker writes it down, as it writes every point.
  test('the ask is in the notes, and the request about the notes is not', async () => {
    const harness = createNotesTickHarness({
      compose: (input, tick): readonly prose.BlockEdit[] =>
        tick === 1
          ? addNotes(input, '- File a task to price the Riverbend slipway')
          : tick === 2
            ? addNotes(input, '- Add a heading called Risks')
            : [],
    });
    await harness.speak({
      speaker: 'A',
      text: 'Claude, file a task to price the Riverbend slipway.',
    });
    await harness.speak({ speaker: 'A', text: 'Claude, add a heading called Risks.' });
    await harness.end();
    const doc = harness.markdown();
    expect(doc).toContain('File a task to price the Riverbend slipway');
    // CONTROL: a request to the note-taker is still kept out of the notes.
    expect(doc).not.toContain('Add a heading called Risks');
    expect(harness.headings()).toContain('Risks');
  });
});
