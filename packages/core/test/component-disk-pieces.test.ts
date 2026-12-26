/**
 * What a range in a tag covers after the file changed around it: its own words
 * or none. Somebody types into that range, so one that slides puts their words
 * in another step, another list item, or the middle of a tag.
 */
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { autoReanchorDoc } from '../src/prose-blocks.ts';
import { applyReadMarkdown, readMarkdown, serializeFragmentToMarkdown } from '../src/prose.ts';
import { MDX, disk, docOf, fileOf, hold, places, tagWith, tagsIn } from './component-disk.ts';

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
    const [a, b, c] = heldAfter(write(A, B, C), write(B, A, C), [A, B, C]);
    expect([A, '']).toContain(a);
    expect([B, '']).toContain(b);
    expect(c).toBe(C);
  });
});

it('a range on all of a step’s children stays on that step when it is numbered again', () => {
  const [a, b] = heldAfter(numbered(A, B), numbered(N, A, B), [`\n${A}\n`, `\n${B}\n`]);
  expect([a, b]).toEqual([`\n${A}\n`, `\n${B}\n`]);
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

describe('a comment on words in a tag', () => {
  /** What a thread made on `words` points at once the file has changed. */
  function commented(from: string, to: string, words: string): string {
    const doc = docOf(from);
    const text = tagWith(doc, words).get(0) as Y.XmlText;
    const at = text.toString().indexOf(words);
    const rel = (k: number) =>
      Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(text, k));
    const thread = new Y.Map<unknown>();
    doc.ydoc.getMap('threads').set('t', thread);
    thread.set('anchor', {
      kind: 'text-range',
      startRel: rel(at),
      endRel: rel(at + words.length),
      snippet: { text: words },
    });
    disk(doc, to);
    autoReanchorDoc(doc.ydoc);
    const now = thread.get('anchor') as { startRel: Uint8Array; endRel: Uint8Array };
    const [a, b] = [now.startRel, now.endRel].map((r) =>
      Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(r), doc.ydoc),
    );
    return a && b && a.type === b.type ? a.type.toString().slice(a.index, b.index) : '';
  }

  it.each([
    ['steps in another order', story(step(A), step(B), step(C)), story(step(C), step(B), step(A))],
    ['a step put first', inline(A, B), inline(N, A, B)],
    ['list items that change places', note(A, B), note(B, A)],
  ])('goes with its words: %s', (_name, from, to) => {
    expect(commented(from, to, A)).toBe(A);
    expect(commented(from, to, B)).toBe(B);
  });

  it('is not put on other words when its own are gone', () => {
    expect(commented(note(A, B), note(N, B), A)).toBe('');
  });
});
