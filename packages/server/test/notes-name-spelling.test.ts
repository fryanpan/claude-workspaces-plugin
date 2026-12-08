/**
 * A name the transcript misheard is written the way the doc title or a task
 * title spells it: "Salt Marsh" and "Saul Marsh" in speech, "Saltmarsh" in the
 * title, "Saltmarsh" in the notes.
 *
 * All fixtures are synthetic. The repo is public.
 */
import { describe, expect, test } from 'bun:test';
import {
  namesIn,
  respellDirective,
  respellText,
  respellings,
  respellingsFor,
} from '../src/notes-name-spelling.ts';
import { buildNotesPrompt } from '../src/notes-prompt-build.ts';
import { input } from './notes-compose-input.ts';

const TITLE = ['Saltmarsh permit renewal', 'Riverbend survey sign-off'];

describe('respellings', () => {
  test('two words that join to a title name, and one word near it', () => {
    const pairs = respellings(
      [
        'The Salt Marsh office wants a new survey.',
        'And the Saul Marsh office gets a copy.',
        'Ask Riverbed for the date.',
      ],
      TITLE,
    );
    expect(pairs).toEqual(
      expect.arrayContaining([
        { heard: 'Salt Marsh', spelled: 'Saltmarsh' },
        { heard: 'Saul Marsh', spelled: 'Saltmarsh' },
        { heard: 'Riverbed', spelled: 'Riverbend' },
      ]),
    );
  });

  test('leaves the title spelling, a possessive and a sentence opener alone', () => {
    expect(
      respellings(
        ["Riverbend's crew does the survey.", 'Saltmarsh is fine.', 'Permits are due.'],
        TITLE,
      ),
    ).toEqual([]);
  });

  test('a word the speaker also says in lower case is a word, not a name', () => {
    expect(respellings(['We met at Riverbed.', 'The riverbed is dry.'], TITLE)).toEqual([]);
  });

  test('no title names, no respellings', () => {
    expect(namesIn(['A plan'])).toEqual([]);
    expect(respellings(['The Salt Marsh office.'], ['A plan'])).toEqual([]);
  });
});

describe('respellText and the prompt', () => {
  const pairs = [{ heard: 'Salt Marsh', spelled: 'Saltmarsh' }];

  test('rewrites the misheard spelling in a note, across a line wrap too', () => {
    expect(respellText('- The Salt Marsh office and the Salt\nMarsh gate', pairs)).toBe(
      '- The Saltmarsh office and the Saltmarsh gate',
    );
    expect(respellText('- Saltmarshes stay', pairs)).toBe('- Saltmarshes stay');
  });

  test('a speaker tag and a link keep their text', () => {
    expect(
      respellText(
        '- [@Salt Marsh](speaker:B?t=3) The Salt Marsh office, see [Salt Marsh](https://example.com/Salt Marsh)',
        pairs,
      ),
    ).toBe(
      '- [@Salt Marsh](speaker:B?t=3) The Saltmarsh office, see [Salt Marsh](https://example.com/Salt Marsh)',
    );
  });

  test('a task title is not a source of spellings', () => {
    const tick = {
      ...input,
      context: { ...input.context, docTitle: 'Weekly huddle', taskTitles: ['Riverbend can renew'] },
      tick: { ...input.tick, turns: [{ turn: 1, text: 'We met the Riverbed team.' }] },
    };
    expect(respellingsFor(tick)).toEqual([]);
    // CONTROL: the same name in the doc title is one.
    const titled = { ...tick, context: { ...tick.context, docTitle: 'Riverbend renewal' } };
    expect(respellingsFor(titled)).toEqual([{ heard: 'Riverbed', spelled: 'Riverbend' }]);
  });

  test('the tick that hears a mishearing is told the title spelling', () => {
    const tick = {
      ...input,
      context: { ...input.context, docTitle: 'Saltmarsh permit renewal' },
      tick: { ...input.tick, turns: [{ turn: 1, text: 'The Salt Marsh office wants a survey.' }] },
    };
    expect(respellingsFor(tick)).toEqual(pairs);
    const { user } = buildNotesPrompt(tick);
    expect(user).toContain(respellDirective(pairs) ?? 'missing');
    // A tick with no mishearing carries no such block.
    expect(buildNotesPrompt(input).user).not.toContain('Write the title spelling');
  });
});
