/**
 * A comment on words in a component's tag, once the file has changed the tag:
 * it is on its own words or it is reported lost, never on other words.
 */
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { getAgentAnchorsMap } from '../src/prose-blocks.ts';
import { autoReanchorDoc } from '../src/prose.ts';
import { disk, docOf, tagWith } from './component-disk.ts';

const A = 'Alice waits by the pier at noon.';
const B = 'Bob rows home before the rain.';
const N = 'A gull calls over Saltmarsh.';

const story = (...parts: string[]) => `<Story id="ferry">\n${parts.join('\n')}\n</Story>`;
const step = (words: string) => `<Step>\n${words}\n</Step>`;
const inline = (...words: string[]) =>
  story(...words.map((w, i) => `<Step id="${i + 1}">${w}</Step>`));
const note = (...words: string[]) => story('{/*', ...words.map((w, i) => `${i + 1}. ${w}`), '*/}');

type Doc = ReturnType<typeof docOf>;

function endsOn(doc: Doc, words: string, inTag = words) {
  const text = tagWith(doc, inTag).get(0) as Y.XmlText;
  const at = text.toString().indexOf(words);
  const rel = (k: number) =>
    Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(text, k));
  return { startRel: rel(at), endRel: rel(at + words.length) };
}

/** A thread on `words`; reads the words it is on, or its kind once it has none. */
function comment(doc: Doc, words: string, inTag = words): () => string {
  const thread = new Y.Map<unknown>();
  doc.ydoc.getMap('threads').set('t', thread);
  thread.set('anchor', {
    kind: 'text-range',
    ...endsOn(doc, words, inTag),
    snippet: { text: words },
  });
  return () => {
    const now = thread.get('anchor') as { kind: string; startRel: Uint8Array; endRel: Uint8Array };
    if (now.kind !== 'text-range') return now.kind;
    const [a, b] = [now.startRel, now.endRel].map((r) =>
      Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(r), doc.ydoc),
    );
    return a && b && a.type === b.type ? a.type.toString().slice(a.index, b.index) : 'unresolved';
  };
}

const sweep = (doc: Doc) => autoReanchorDoc(doc.ydoc);

describe('a comment on words in a tag', () => {
  it.each([
    ['steps in another order', story(step(A), step(B), step(N)), story(step(N), step(B), step(A))],
    ['a step put first', inline(A, B), inline(N, A, B)],
    ['list items that change places', note(A, B), note(B, A)],
  ])('stays with its words: %s', (_name, from, to) => {
    for (const words of [A, B]) {
      const doc = docOf(from);
      const on = comment(doc, words);
      disk(doc, to);
      sweep(doc);
      expect(on()).toBe(words);
    }
  });

  it.each([
    ['replaced', note(A, B), note(N, B)],
    ['taken out', inline(A, B), inline(B)],
    ['changed', inline(A, B), inline(A.replace('noon', 'dusk'), B)],
    [
      'in two places now',
      story(step(A), step(B)),
      story(step(`${A} Yes.`), step(B), step(`${A} No.`)),
    ],
  ])('is lost, and counted, when its words are %s', (_name, from, to) => {
    const doc = docOf(from);
    const on = comment(doc, A);
    disk(doc, to);
    expect(sweep(doc)).toEqual({ checked: 1, reanchored: 0, stillOrphan: 1 });
    expect(on()).toBe('orphan');
  });

  it.each([
    ['its step is taken out', story(step(B))],
    ['its words change', story(step('Alice waits.'), step(B))],
    ['its step is taken out and the other changes', story(step(B.replace('rows', 'swims')))],
  ])('is not moved to the same word in another step: %s', (_name, next) => {
    const doc = docOf(story(step(A), step(B)));
    // In the doc twice: once in each step.
    const on = comment(doc, 'the', A);
    disk(doc, next);
    expect(sweep(doc)).toEqual({ checked: 1, reanchored: 0, stillOrphan: 1 });
    // Nor by a later look, when the other one is the only one.
    expect(sweep(doc)).toMatchObject({ reanchored: 0 });
    expect(on()).toBe('orphan');
  });

  it('is not moved into another word, or once lost to words outside the tag', () => {
    const doc = docOf(story(step(A), step(B)));
    const on = comment(doc, 'noon');
    disk(doc, story(step('Alice waits.'), step(B), step('This afternoon.')));
    sweep(doc);
    expect(on()).toBe('orphan');
    disk(doc, story(step('Alice waits.'), step(B)), 'Riverbend opens at noon.');
    sweep(doc);
    expect(on()).toBe('orphan');
  });

  it('is on its words again when the file brings them back', () => {
    const doc = docOf(note(A, B));
    const on = comment(doc, A);
    disk(doc, note(N, B));
    sweep(doc);
    disk(doc, note(N, A, B));
    sweep(doc);
    expect(on()).toBe(A);
  });

  it('stays where it is when a person, not the file, changes its words', () => {
    const doc = docOf(note(A, B));
    const on = comment(doc, A);
    const text = tagWith(doc, A).get(0) as Y.XmlText;
    text.insert(text.toString().indexOf('noon'), 'high ');
    disk(doc, note(A.replace('noon', 'high noon'), N));
    expect(sweep(doc)).toMatchObject({ reanchored: 0, stillOrphan: 0 });
    expect(on()).toBe(A.replace('noon', 'high noon'));
  });

  it('an anchor an agent made goes when its words do, and stays when they stay', () => {
    const doc = docOf(note(A, B));
    const own = getAgentAnchorsMap(doc.ydoc);
    for (const words of [A, B]) {
      const entry = new Y.Map<unknown>();
      own.set(words, entry);
      for (const [name, rel] of Object.entries(endsOn(doc, words))) entry.set(name, rel);
    }
    disk(doc, note(N, B));
    expect([...own.keys()]).toEqual([B]);
  });
});
