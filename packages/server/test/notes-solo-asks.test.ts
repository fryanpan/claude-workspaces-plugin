/**
 * What a solo speaker asks of the note-taker: found per clause, quoted back on
 * the tick, kept out of the notes, and — for a named heading — made in code.
 *
 * All fixtures are synthetic. The repo is public.
 */
import { describe, expect, test } from 'bun:test';
import { contentWords, type prose } from '@claude-workspaces/core';
import { buildNotesPrompt } from '../src/notes-prompt-build.ts';
import {
  askedHeadingEdits,
  decisionClause,
  dropAskNotes,
  leadPartOf,
  soloAskDirective,
  soloAsks,
} from '../src/notes-solo-asks.ts';
import { input } from './notes-compose-input.ts';

const said = (text: string) => [{ text }];

describe('soloAsks', () => {
  test('a named heading, an address to Claude and a "for the notes" request', () => {
    expect(
      soloAsks(said('Add a heading called Next steps at the end, we will fill it in.')),
    ).toEqual([
      {
        sentence: 'Add a heading called Next steps at the end, we will fill it in.',
        heading: 'Next steps',
      },
    ]);
    expect(soloAsks(said('For the notes, keep the action items in their own list.'))).toHaveLength(
      1,
    );
  });

  test('a request and a point in one sentence: only the request is the request', () => {
    const asks = soloAsks(
      said(
        'Claude, write the survey point as a decision, and the inspector also wants photos of the north gate.',
      ),
    );
    expect(asks.map((a) => a.sentence)).toEqual(['Claude, write the survey point as a decision']);
  });

  test('an instruction about the work, or dictation, is not a request to the notes', () => {
    for (const text of [
      'Remove the plan and review buttons from the header.',
      'Start with the list of permits we already hold.',
      'Riverbend is waiting on me for the access permit.',
      'Make a decision on the fence repair by Friday.',
      'Write the open questions up for the council.',
    ]) {
      expect(soloAsks(said(text))).toEqual([]);
    }
  });

  test('the directive quotes each request, and only a solo tick is sent it', () => {
    const text = 'Add a heading called Risks.';
    expect(soloAskDirective(said(text))).toContain('Add the heading "Risks"');
    const turns = [{ turn: 1, text }];
    const solo = { ...input, multiSpeaker: false, tick: { ...input.tick, turns } };
    expect(buildNotesPrompt(solo).user).toContain('Add the heading "Risks"');
    expect(buildNotesPrompt({ ...solo, multiSpeaker: true }).user).not.toContain('Add the heading');
  });
});

describe('soloAsks: dictation that is not a request', () => {
  test.each([
    'Claude Code crashes when the iPad sleeps.',
    'Make a decision on the fence vendor by Friday.',
    'Keep the decision log updated every week.',
    'Add a section on permits to the onboarding guide.',
    'Write the open questions down for the county.',
  ])('%s', (text) => {
    expect(soloAsks(said(text))).toEqual([]);
  });

  test('CONTROL: the same openings asking the notes are requests', () => {
    expect(soloAsks(said('Claude, add a heading called Risks.'))).toHaveLength(1);
    expect(soloAsks(said('Add a section called Permits.'))).toHaveLength(1);
    expect(soloAsks(said('Write the fence point as a decision.'))).toHaveLength(1);
  });
});

describe('a named ask: the note-taker’s or the lead’s', () => {
  test.each([
    'Claude, file a task to price the Riverbend slipway.',
    'Claude, can you add some notes to the meeting too?',
    'Team Lead, what is left on the Harborlight task?',
  ])('the lead’s, and a point to note: %s', (text) => {
    expect(leadPartOf(text)).toBe(text);
    expect(soloAsks(said(text))).toEqual([]);
  });

  test.each([
    'Claude, add a heading called Risks.',
    'Claude add a heading called Risks.',
    'Hi Claude, add a heading called Risks.',
    'Team Lead, write the survey point as a decision.',
    'Claude can you put the fence point in its own list?',
    'Harborlight Lead, add a heading called Risks.',
  ])('the note-taker’s, and not the lead’s: %s', (text) => {
    expect(leadPartOf(text)).toBeNull();
    expect(soloAsks(said(text))).toHaveLength(1);
  });

  test('a turn with both: each clause goes to one side', () => {
    const first = 'Claude, add a heading called Risks, and file a task for the fence.';
    expect(leadPartOf(first)).toBe('file a task for the fence.');
    expect(soloAsks(said(first)).map((a) => a.heading)).toEqual(['Risks']);
    const second = 'Claude, file a task for the fence. Also add a heading called Risks.';
    expect(leadPartOf(second)).toBe('Claude, file a task for the fence.');
    expect(soloAsks(said(second)).map((a) => a.heading)).toEqual(['Risks']);
  });
});

describe('decisionClause', () => {
  test('a label request licenses by its subject, not by its own words', () => {
    const d = decisionClause('Write the survey point as a decision.');
    expect(d.one).toBe(true);
    expect([...d.words]).toEqual(contentWords('survey'));
  });

  test('CONTROL: an ordinary deciding clause keeps every word', () => {
    const d = decisionClause('We decided the survey point goes first.');
    expect(d.one).toBe(false);
    expect(d.words.size).toBeGreaterThan(2);
  });
});

describe('dropAskNotes', () => {
  const asks = [
    'For the notes, keep the action items in their own list at the end.',
    'Claude, write the survey point as a decision',
  ];

  test('drops a note restating a request, and keeps the points beside it', () => {
    const out = dropAskNotes(
      [
        {
          op: 'insert_under_heading',
          headingId: 'h',
          markdown:
            '- Keep the action items in their own list at the end\n- Inspector wants photos of the north gate',
        },
      ],
      asks,
    );
    expect(out.dropped).toBe(1);
    expect(out.edits).toEqual([
      {
        op: 'insert_under_heading',
        headingId: 'h',
        markdown: '- Inspector wants photos of the north gate',
      },
    ]);
  });

  test('a replace, and every edit when nothing was asked, pass through', () => {
    const replace: prose.BlockEdit = {
      op: 'replace_block',
      blockId: 'b',
      markdown: '- **Decision:** I sign off on the survey',
    };
    expect(dropAskNotes([replace], asks).edits).toEqual([replace]);
    const insert: prose.BlockEdit = {
      op: 'insert_at_end',
      markdown: '- Keep the action items in their own list',
    };
    expect(dropAskNotes([insert], []).edits).toEqual([insert]);
  });
});

describe('askedHeadingEdits', () => {
  const outline = [
    { id: 'h', kind: 'heading', nodeName: 'heading', level: 3, text: 'Permit renewal' },
  ] as prose.OutlineEntry[];
  const asks = soloAsks(said('Add a heading called Next steps at the end.'));

  test('adds the asked-for heading at the notes level when nothing else did', () => {
    expect(askedHeadingEdits(asks, [], outline, 'h')).toEqual([
      { op: 'insert_under_heading', headingId: 'h', markdown: '### Next steps' },
    ]);
  });

  test('without a notes heading it goes at the end of the doc', () => {
    expect(askedHeadingEdits(asks, [], outline, undefined)).toEqual([
      { op: 'insert_at_end', markdown: '## Next steps' },
    ]);
  });

  test('adds nothing when the composer or the doc already has it', () => {
    expect(
      askedHeadingEdits(asks, [{ op: 'insert_at_end', markdown: '### Next Steps' }], outline, 'h'),
    ).toEqual([]);
    const has = [
      ...outline,
      { id: 'n', kind: 'heading', nodeName: 'heading', level: 3, text: 'Next steps' },
    ];
    expect(askedHeadingEdits(asks, [], has as prose.OutlineEntry[], 'h')).toEqual([]);
  });
});

describe("dropAskNotes: a note that shares a request's words", () => {
  test('a note naming who acts is kept', () => {
    const insert: prose.BlockEdit = {
      op: 'insert_at_end',
      markdown: '- Action items: Bob to send the list',
    };
    const asks = ['For the notes, keep the action items in their own list at the end.'];
    expect(dropAskNotes([insert], asks)).toEqual({ edits: [insert], dropped: 0 });
  });
});
