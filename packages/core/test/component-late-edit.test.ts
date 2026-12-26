/**
 * An edit made on a page that had not seen the file change, merged after it.
 * In words the file left alone it is kept; in words the file took out the tag
 * reads as the file does, with nothing of the edit left loose in it.
 */
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { getProseFragment } from '../src/prose.ts';
import { disk, docOf, tagsIn, textOf } from './component-disk.ts';

const A = 'Alice waits by the pier at noon.';
const B = 'Bob rows home before the rain.';
const N = 'A gull calls over Saltmarsh.';
const step = (words: string, attrs = '') => `<Step${attrs}>\n${words}\n</Step>`;
const story = (...parts: string[]) => `<Story id="ferry">\n${parts.join('\n')}\n</Story>`;
const TWO = story(step(A), step(B));

type Edit = (text: Y.XmlText) => void;
const type =
  (words: string, insert: string): Edit =>
  (text) =>
    text.insert(text.toString().indexOf(words) + words.length, insert);
const without =
  (words: string): Edit =>
  (text) =>
    text.delete(text.toString().indexOf(words), words.length);

/** The tag once `edit`, on a page still showing `was`, meets the file, read as
 *  each of `files` in turn, on the server; both sides have to agree. */
function merged(was: string, files: string[], edit: Edit, seen = false): string {
  const server = docOf(was);
  const ydoc = new Y.Doc();
  const page = { ydoc, fragment: getProseFragment(ydoc) };
  const sync = (from: Y.Doc, to: Y.Doc) => Y.applyUpdate(to, Y.encodeStateAsUpdate(from));
  const make = () => edit(tagsIn(page)[0]?.get(0) as Y.XmlText);
  sync(server.ydoc, ydoc);
  if (!seen) make();
  for (const next of files) disk(server, next);
  if (seen) {
    sync(server.ydoc, ydoc);
    make();
  }
  sync(ydoc, server.ydoc);
  sync(server.ydoc, ydoc);
  const [here, there] = [server, page].map((d) => tagsIn(d).map(textOf).join('\n\n'));
  expect(there).toBe(here);
  return here as string;
}

describe('an edit merged after the file changed the tag', () => {
  it.each<[string, string, string, Edit, string]>([
    [
      'beside a step that changed',
      TWO,
      story(step(N), step(B)),
      type(B, ' Oh.'),
      story(step(N), step(`${B} Oh.`)),
    ],
    [
      'beside a step taken out',
      TWO,
      story(step(B)),
      type('Bob', 'by'),
      story(step(B.replace('Bob', 'Bobby'))),
    ],
    [
      'above a step put in',
      TWO,
      story(step(A), step(N), step(B)),
      type(A, ' Oh.'),
      story(step(`${A} Oh.`), step(N), step(B)),
    ],
  ])('is kept in words the file left alone: %s', (_name, was, next, edit, want) => {
    expect(merged(was, [next], edit)).toBe(want);
  });

  it.each<[string, string, Edit]>([
    ['typed at the end of a step taken out', story(step(B)), type(A, ' Then she sings.')],
    ['typed inside a step taken out', story(step(B)), type('waits', ' long')],
    ['typed at the end of words replaced', story(step(N), step(B)), type(A, ' Then she sings.')],
    ['typed at the start of words replaced', story(step(N), step(B)), type('<Step>\n', 'Look: ')],
    [
      'a step cut in two, then taken out',
      story(step(B)),
      type('Alice waits', '\n</Step>\n<Step>\n'),
    ],
    [
      'a step deleted, its words changed',
      story(step(A.replace('noon', 'dusk')), step(B)),
      without(step(A)),
    ],
    [
      'a step deleted, an attribute put on it',
      story(step(A, ' at="pier"'), step(B)),
      without(`${step(A)}\n`),
    ],
    [
      'a step deleted, the file having put a passage in it',
      story(step(`${N}\n\n${A}`), step(B)),
      without(step(A)),
    ],
    ['two steps joined, one replaced', story(step(A), step(N)), without('\n</Step>\n<Step>\n')],
  ])('leaves nothing loose in words it took out: %s', (_name, next, edit) => {
    const now = merged(TWO, [next], edit);
    expect(now).toBe(next);
  });

  it.each<[string, string, Edit, string]>([
    [
      'before a step',
      story(step(B)),
      type('<Story id="ferry">\n', `${step(N)}\n`),
      story(step(N), step(B)),
    ],
    [
      'at the start of new words',
      story(step(N), step(B)),
      type('<Step>\n', 'Look: '),
      story(step(`Look: ${N}`), step(B)),
    ],
    [
      'at the end of new words',
      story(step(N), step(B)),
      type(N, ' Oh.'),
      story(step(`${N} Oh.`), step(B)),
    ],
    [
      'of the steps on both sides of a new one',
      story(step(A), step(N), step(B)),
      (text) => {
        text.doc?.transact(() => {
          without(`${step(A)}\n`)(text);
          without(`\n${step(B)}`)(text);
        });
      },
      story(step(N)),
    ],
    ['of the new words whole', story(step(N), step(B)), without(N), story(step(''), step(B))],
  ])('is kept when the page had seen the file: %s', (_name, next, edit, want) => {
    expect(merged(TWO, [next], edit, true)).toBe(want);
  });

  const card = (attrs: string) => `<Card ${attrs}alt="Bob" />`;
  const list = (...words: string[]) => `<L items={[${words.map((w) => `"${w}"`).join(',')}]} />`;
  const passages = (...words: string[]) => story(words.join('\n\n'));
  const note = (...words: string[]) =>
    story('{/*', ...words.map((w, i) => `${i + 1}. ${w}`), '*/}');
  it.each<[string, string, string[], Edit]>([
    [
      'a string the file replaced',
      list('Alice', 'Bob', 'Riverbend'),
      [list('Alice', 'Saltmarsh', 'Riverbend')],
      without(',"Bob"'),
    ],
    [
      'an item the file numbered again',
      note('Alice', 'Bob', 'Riverbend'),
      [note('Saltmarsh', 'Alice', 'Bob', 'Riverbend')],
      without('Bob\n3. '),
    ],
    [
      'a passage the file reworded',
      passages(A, B, 'End.'),
      [passages(A, N, 'End.')],
      without(`${B}\n\n`),
    ],
    [
      'a step two files changed',
      story(step(`${A}\n\n${B}`), step('End.')),
      [
        story(step(`${A}\n\n${N}\n\n${B}`), step('End.')),
        story(step(`${N}\n\n${B}`), step('End.')),
      ],
      without(`${step(`${A}\n\n${B}`)}\n`),
    ],
  ])('leaves no part when it takes out %s', (_name, was, files, edit) => {
    expect(merged(was, files, edit)).toBe(files.at(-1));
  });

  it('does not put an attribute on a tag that the file has put there too', () => {
    const next = card('title="Bob" ');
    expect(merged(card(''), [next], type('<Card ', 'title="Alice" '))).toBe(next);
  });

  it.each<[string, string, string[], Edit, string]>([
    [
      'an attribute',
      card('title="Alice" '),
      [card('title="Cat" '), card('')],
      type('<Card ', 'title="Dog" '),
      card('title="Dog" '),
    ],
    [
      'a step',
      TWO,
      [story(step(N), step(B)), story(step(B))],
      type('<Story id="ferry">\n', `${step('Look.')}\n`),
      story(step('Look.'), step(B)),
    ],
    [
      'the last string of a list',
      list('Alice', 'Bob'),
      [list('Alice', 'Cat'), list('Alice')],
      type('"Alice"', ',"Dog"'),
      list('Alice', 'Dog'),
    ],
  ])('is kept where the file changed and then took out %s', (_name, was, files, edit, want) => {
    expect(merged(was, files, edit, true)).toBe(want);
  });

  it('at the end of words with no space after them leaves nothing loose', () => {
    const was = story('<Step>Alice <b>x</b> Bob</Step>', step(B));
    const next = story('<Step>Alice <b>x</b></Step>', step(B));
    expect(merged(was, [next], type('</b> Bob', ' Oh.'))).toBe(next);
  });
});
