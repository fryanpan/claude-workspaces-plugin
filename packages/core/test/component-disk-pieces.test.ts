/**
 * What a range in a tag covers after the file changed around it: its own words
 * or none. Somebody types into that range, so one that slides puts their words
 * in another step, another list item, or the middle of a tag.
 */
import { describe, expect, it } from 'vitest';
import { applyReadMarkdown, readMarkdown, serializeFragmentToMarkdown } from '../src/prose.ts';
import { MDX, disk, docOf, fileOf, hold, places, tagsIn } from './component-disk.ts';

const A = 'Alice waits by the pier at noon.';
const B = 'Bob rows home before the rain.';
const C = 'Harborlight mill grinds barley.';
const N = 'A gull calls over Saltmarsh.';

const story = (...parts: string[]) => `<Story id="ferry">\n${parts.join('\n')}\n</Story>`;
const step = (words: string, attrs = '') => `<Step${attrs}>\n${words}\n</Step>`;
const numbered = (...words: string[]) => story(...words.map((w, i) => step(w, ` id="${i + 1}"`)));
const inline = (...words: string[]) =>
  story(...words.map((w, i) => `<Step id="${i + 1}">${w}</Step>`));
const note = (...words: string[]) => story('{/*', ...words.map((w, i) => `${i + 1}. ${w}`), '*/}');
const shortNote = (...words: string[]) =>
  story(`{/* ${words.map((w, i) => `${i + 1}. ${w}`).join('\n    ')} */}`);
const bullets = (...words: string[]) => story('{/*', ...words.map((w) => `- ${w}`), '*/}');
const passages = (...words: string[]) => story(words.join('\n\n'));
const strings = (...words: string[]) =>
  `<Card id="ferry" items={[${words.map((w) => `{ text: "${w}" }`).join(', ')}]} />`;

const plainStrings = (...words: string[]) =>
  `<Card id="ferry" items={[${words.map((w) => `"${w}"`).join(', ')}]} />`;

/** What ranges on `held` cover once `from` has become `to`. */
function heldAfter(from: string, to: string, held: string[]): Array<string | null> {
  const doc = docOf(from);
  const ranges = held.map((w) => hold(doc, w));
  disk(doc, to);
  return ranges.map((r) => r());
}

describe.each([
  ['steps numbered by id', numbered],
  ['steps numbered by id, on one line each', inline],
  ['a numbered list in a comment', note],
  ['a numbered list on the lines of a comment', shortNote],
  ['a bulleted list in a comment', bullets],
  ['strings in a list', plainStrings],
  ['passages', passages],
  ['strings in an expression', strings],
])('%s', (_name, write) => {
  it.each([
    ['one put first', [N, A, B, C], [A, B, C]],
    ['one put between', [A, N, B, C], [A, B, C]],
    ['the first taken out', [B, C], ['', B, C]],
    ['the middle one taken out', [A, C], [A, '', C]],
    ['the first replaced', [N, B, C], ['', B, C]],
    ['the last replaced', [A, B, N], [A, B, '']],
  ])('with %s, each range keeps its own words', (_what, next, want) => {
    expect(heldAfter(write(A, B, C), write(...next), [A, B, C])).toEqual(want);
  });

  it('with two that change places, no range takes the other’s words', () => {
    for (const next of [
      [B, A, C],
      [C, A, B],
      [C, B, A],
    ]) {
      heldAfter(write(A, B, C), write(...next), [A, B, C]).forEach((now, i) => {
        // Null when the tag was replaced: nothing could be told of it.
        expect([[A, B, C][i], '', null]).toContain(now);
      });
    }
  });
});

it('a range on all of a step’s children stays on that step when it is numbered again', () => {
  const [a, b] = heldAfter(numbered(A, B), numbered(N, A, B), [`\n${A}\n`, `\n${B}\n`]);
  expect([a, b]).toEqual([`\n${A}\n`, `\n${B}\n`]);
});

describe('a change in one step', () => {
  it.each([
    ['a passage put last', step(B), step(`${B}\n\n${N}`)],
    ['the one attribute of a tag', '<Card a="Bob" />', '<Card a="Cat" />'],
    [
      'an attribute beside a number',
      '<Stat value="42" max="100" />',
      '<Stat value="42" max="120" />',
    ],
    ['an image', step(`${B}\n\n<img src="a" />`), step(`${B}\n\n<img src="b" />`)],
    ['the indent of a line', step(B), `<Step>\n  ${B}\n</Step>`],
    ['words with no space before a tag', step('Bob<b>x</b>row'), step('Cat<b>x</b>row')],
    ['words between two tags', step('Bob<br/>row<br/>home'), step('Bob<br/>ride<br/>home')],
    ['a step that becomes a copy of the held one', step(B), step(A)],
  ])('leaves a range in another step open: %s', (_name, from, to) => {
    const wrap = (x: string) => story(step(A), x);
    const doc = docOf(wrap(from));
    const range = hold(doc, A);
    disk(doc, wrap(to));
    expect(range()).toBe(A);
  });
});

describe('words that are there twice, or are only a number', () => {
  it.each([
    [
      'the first of two equal steps',
      story(step('Same'), step('Same'), step(A)),
      story(step('Same'), step('Same'), step(B)),
      'Same',
    ],
    [
      'an attribute’s number, when the next one changes',
      '<Stat value="42" max="100" />',
      '<Stat value="42" max="120" />',
      '42',
    ],
    [
      'a step’s number, when it is numbered again',
      story(step('42', ' id="1"'), step(A)),
      story(step('42', ' id="2"'), step(A)),
      '42',
    ],
  ])('stay held while all around them stays: %s', (_name, from, to, words) => {
    expect(heldAfter(from, to, [words])).toEqual([words]);
  });

  it('are let go when it cannot be told which one went', () => {
    const [now] = heldAfter(
      story(step('Same'), step('Same'), step(A)),
      story(step('Same'), step(B)),
      ['Same'],
    );
    expect(['', null]).toContain(now);
  });
});

describe('a passage with a tag in it, held whole', () => {
  const WAITS = 'Alice <b>waits</b> here.';
  it.each([
    ['its lead words changed', WAITS, story(WAITS), story('Bob and <b>waits</b> here.')],
    [
      'another passage put in the middle of it',
      WAITS,
      story(WAITS),
      story('Alice sings.\n\nBob and <b>waits</b> here.'),
    ],
    [
      'a heading put before one that starts with a tag',
      '<b>Bold</b> start of it.',
      story('# Title\n<b>Bold</b> start of it.'),
      story('# Title\n## Sub\n<b>Bold</b> start of it.'),
    ],
    [
      'a list item that is all one tag, taken out',
      '<b>Alice</b>',
      story('- <b>Alice</b>\n- <b>Bob</b>'),
      story('- <b>Bob</b>'),
    ],
    [
      'a table row, taken out',
      '| <b>Alice</b> | <i>yes</i> |',
      story('| a | b |\n| --- | --- |\n| <b>Alice</b> | <i>yes</i> |\n| <b>Bob</b> | <i>no</i> |'),
      story('| a | b |\n| --- | --- |\n| <b>Bob</b> | <i>no</i> |'),
    ],
  ])('takes in nothing else: %s', (_name, words, from, to) => {
    const [now] = heldAfter(from, to, [words]);
    expect([words, '', null]).toContain(now);
  });

  it('stays held when the file changes another', () => {
    const next = passages(WAITS, N);
    expect(heldAfter(passages(WAITS, B), next, [WAITS])).toEqual([WAITS]);
  });
});

describe('a tag that loses its children', () => {
  it.each([
    ['an id', '<Step id="pier">', '<Step id="pier" />'],
    ['no id', '<Step>', '<Step />'],
  ])('with %s: the range is empty, not inside the opening tag', (_name, open, empty) => {
    expect(
      heldAfter(story(`${open}\n${A}\n</Step>`, step(B)), story(empty, step(B)), [A, B]),
    ).toEqual(['', B]);
  });

  it.each([
    '<Story id="ferry" />',
    '<Story id="ferry" pace={2} />',
    `<Story id="ferry" text="${A}" />`,
  ])('at the top, as `%s`, is a new tag', (next) => {
    const doc = docOf(`<Story id="ferry">${A}</Story>`);
    const was = tagsIn(doc);
    disk(doc, next);
    expect(places(doc, was)).toEqual([-1]);
  });
});

describe('attributes', () => {
  const card = (attrs: string) => `<Card id="ferry" ${attrs} />`;
  it('keep their own words when one is put before them', () => {
    const next = card(`subtitle="${N}" title="${A}"`);
    expect(heldAfter(card(`title="${A}"`), next, [A])).toEqual([A]);
  });

  it('that trade words or places never take each other’s', () => {
    const both = card(`title="${A}" caption="${B}"`);
    for (const next of [
      card(`title="${B}" caption="${A}"`),
      card(`caption="${B}" title="${A}"`),
      card(`caption="${B}"`),
    ]) {
      const [a, b] = heldAfter(both, next, [A, B]);
      expect([A, '']).toContain(a);
      expect([B, '']).toContain(b);
    }
  });

  it('that two tags share do not make them one', () => {
    const photo = (name: string, words: string) =>
      `<Card image="https://cdn.harborlight.example/spring/${name}.jpg" width="640">${words}</Card>`;
    const next = story(photo('marsh', 'Bob rows home.'), photo('mill', C));
    expect(heldAfter(story(photo('pier', A), photo('mill', C)), next, [A, C])).toEqual(['', C]);
  });
});

it('a file with changes between a great many tags is written in a bounded number of steps', () => {
  const blocks = (n: number) =>
    Array.from({ length: 120 }, (_, i) => [`<Step at="${i}">Oar</Step>`, `Tide ${i + n}.`]).flat();
  const doc = docOf(...blocks(0));
  const was = tagsIn(doc);
  let writes = 0;
  applyReadMarkdown(doc.fragment, readMarkdown(fileOf(...blocks(500)), MDX), (write) => {
    writes++;
    doc.ydoc.transact(write);
  });
  expect(writes).toBeLessThanOrEqual(60);
  expect(places(doc, was)).toEqual(was.map((_, i) => i));
  expect(serializeFragmentToMarkdown(doc.fragment)).toBe(
    serializeFragmentToMarkdown(docOf(...blocks(500)).fragment),
  );
});

describe('a tag that is too much work to compare', () => {
  it.each([
    ['changed in too many places', (n: number) => `Tide ${n}.`],
    ['with too many tags in tags', (n: number) => `${'<b>'.repeat(200)}${n}${'</b>'.repeat(200)}`],
  ])('is replaced whole: %s', (_name, words) => {
    const lines = (k: number) =>
      story(
        'Riverbend tides',
        '',
        ...Array.from({ length: 1200 }, (_, i) => `- ${i % 2 ? words(i) : words(i * k)}`),
      );
    const doc = docOf(lines(1));
    const was = tagsIn(doc);
    disk(doc, lines(3));
    expect(places(doc, was)).toEqual([-1]);
  });
});
