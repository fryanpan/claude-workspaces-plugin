/**
 * A file that changed on disk under a component somebody is editing: the tag
 * keeps its element, so the page keeps the drawing and what is open in it, and
 * a range held in the tag still covers the words it was made on. A tag that
 * cannot be told apart from another is replaced, as before.
 */
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  applyMarkdownToFragment,
  getProseFragment,
  parseMarkdownBlocks,
  serializeFragmentToMarkdown,
} from '../src/prose.ts';

const MDX = { mdx: true };
const IMPORT = "import Story from './parts/story.tsx'\nimport Step from './parts/step.tsx'";

interface Doc {
  ydoc: Y.Doc;
  fragment: Y.XmlFragment;
}

function docOf(...blocks: string[]): Doc {
  const ydoc = new Y.Doc();
  const fragment = getProseFragment(ydoc);
  fragment.push(parseMarkdownBlocks(fileOf(...blocks), MDX));
  return { ydoc, fragment };
}

const fileOf = (...blocks: string[]) => `${['# Riverbend', IMPORT, ...blocks].join('\n\n')}\n`;

const textOf = (el: Y.XmlElement) => (el.get(0) as Y.XmlText).toString();
const tagsIn = ({ fragment }: Doc) =>
  fragment
    .toArray()
    .filter(
      (b): b is Y.XmlElement =>
        b instanceof Y.XmlElement && b.nodeName === 'codeBlock' && textOf(b).startsWith('<'),
    );
/** Where each tag now in the doc stood in `was`; -1 for a new element. */
const places = (doc: Doc, was: Y.XmlElement[]) => tagsIn(doc).map((t) => was.indexOf(t));
/** The one tag whose source holds `words`. */
function tagWith(doc: Doc, words: string): Y.XmlElement {
  const found = tagsIn(doc).filter((t) => textOf(t).includes(words));
  expect(found).toHaveLength(1);
  return found[0] as Y.XmlElement;
}

/** `words` of the tag that holds them, held as a component holds a range: by
 *  the characters just outside. Null once its place is gone. */
function hold(doc: Doc, words: string, inTag = words): () => string | null {
  const text = tagWith(doc, inTag).get(0) as Y.XmlText;
  const from = text.toString().indexOf(words);
  const start = Y.createRelativePositionFromTypeIndex(text, from, -1);
  const end = Y.createRelativePositionFromTypeIndex(text, from + words.length, 0);
  return () => {
    if (text._item === null || text._item.deleted) return null;
    const a = Y.createAbsolutePositionFromRelativePosition(start, doc.ydoc);
    const b = Y.createAbsolutePositionFromRelativePosition(end, doc.ydoc);
    if (!a || !b) return null;
    return text.toString().slice(a.index, b.index);
  };
}

/** Apply the file and check the doc is that file, whatever was kept. */
function disk(doc: Doc, ...blocks: string[]): void {
  applyMarkdownToFragment(doc.fragment, fileOf(...blocks), MDX);
  expect(serializeFragmentToMarkdown(doc.fragment)).toBe(
    serializeFragmentToMarkdown(docOf(...blocks).fragment),
  );
}

const TOUR = `<Story id="ferry" pace={2}>
<Step at="pier">
The ferry leaves the pier at noon.

It carries eleven bicycles.
</Step>
<Step at="mill">
Harborlight mill grinds barley.
</Step>
<Step at="marsh">
Saltmarsh herons nest early.
</Step>
</Story>`;
const PIER = 'The ferry leaves the pier at noon.\n\nIt carries eleven bicycles.';
const MILL = 'Harborlight mill grinds barley.';

describe('a tag whose source changed on disk keeps its element', () => {
  it('and a range beside the change, above it and below it', () => {
    const doc = docOf('Above.', TOUR, 'Below.');
    const tag = tagWith(doc, MILL);
    const pier = hold(doc, PIER);
    const mill = hold(doc, MILL);
    disk(doc, 'Above.', TOUR.replace('pace={2}', 'pace={3}').replace('herons', 'grebes'), 'Below.');
    expect(places(doc, [tag])).toEqual([0]);
    expect([pier(), mill()]).toEqual([PIER, MILL]);
  });

  it('and a range the change is inside', () => {
    const doc = docOf(TOUR);
    const pier = hold(doc, PIER);
    const mill = hold(doc, MILL);
    disk(doc, TOUR.replace('noon', 'dusk').replace('barley', 'rye and barley'));
    expect(pier()).toBe(PIER.replace('noon', 'dusk'));
    expect(mill()).toBe('Harborlight mill grinds rye and barley.');
  });

  it('while blocks above and below it are written, added and removed', () => {
    const doc = docOf('One.', 'Two.', TOUR, 'Three.', 'Four.');
    const tag = tagWith(doc, MILL);
    const mill = hold(doc, MILL);
    disk(doc, 'New.', 'One, again.', TOUR.replace('noon', 'dusk'), 'Four.', 'Five.');
    expect(places(doc, [tag])).toEqual([0]);
    expect(mill()).toBe(MILL);
  });

  it('and keeps its id, but not the agent’s name for it', () => {
    const doc = docOf(TOUR);
    const tag = tagWith(doc, MILL);
    tag.setAttribute('cwId', 'b-harborlight');
    tag.setAttribute('cwAuthor', 'agent-harborlight');
    disk(doc, TOUR.replace('noon', 'dusk'));
    expect(places(doc, [tag])).toEqual([0]);
    expect(tag.getAttribute('cwId')).toBe('b-harborlight');
    expect(tag.getAttribute('cwAuthor')).toBeUndefined();
  });

  it('when its words are all new, if the id is the same', () => {
    const doc = docOf('<Story id="ferry">Riverbend has a mill.</Story>');
    const tag = tagWith(doc, 'mill');
    disk(doc, '<Story id="ferry">Saltmarsh herons nest early.</Story>');
    expect(places(doc, [tag])).toEqual([0]);
  });

  it('never cutting a two-part character', () => {
    const doc = docOf('<Story id="ferry">a 😀 b</Story>');
    const words = hold(doc, 'a 😀 b');
    disk(doc, '<Story id="ferry">a 😁 b</Story>');
    expect(words()).toBe('a 😁 b');
  });
});

describe('a step added, taken out or moved inside the tag', () => {
  const step = (at: string, words: string) => `<Step at="${at}">\n${words}\n</Step>\n`;
  const NEW = step('dock', 'Riverbend dock opens Sunday.');

  it.each([
    ['above the open one', TOUR.replace('<Step at="mill">', `${NEW}<Step at="mill">`)],
    ['below it', TOUR.replace('<Step at="marsh">', `${NEW}<Step at="marsh">`)],
    ['first', TOUR.replace('<Step at="pier">', `${NEW}<Step at="pier">`)],
    ['last', TOUR.replace('</Story>', `${NEW}</Story>`)],
    ['one taken out above', TOUR.replace(step('pier', PIER), '')],
  ])('%s leaves each range on its own step', (_name, next) => {
    const doc = docOf(TOUR);
    const mill = hold(doc, MILL);
    const marsh = hold(doc, 'Saltmarsh herons nest early.');
    disk(doc, next);
    expect([mill(), marsh()]).toEqual([MILL, 'Saltmarsh herons nest early.']);
  });

  it('leaves the range of a step taken out empty, and not on the next step', () => {
    const doc = docOf(TOUR);
    const mill = hold(doc, MILL);
    disk(doc, TOUR.replace(step('mill', MILL), ''));
    expect(mill()).toBe('');
  });

  it('never puts one step’s range on another when steps change places', () => {
    const doc = docOf(TOUR);
    const pier = hold(doc, PIER);
    const mill = hold(doc, MILL);
    disk(
      doc,
      TOUR.replace(
        step('pier', PIER) + step('mill', MILL),
        step('mill', MILL) + step('pier', PIER),
      ),
    );
    expect([PIER, '']).toContain(pier());
    expect([MILL, '']).toContain(mill());
  });

  it('keeps a passage between two marks of one text when another is put between them', () => {
    const TAG =
      '<Story id="ferry">\n[1] Alice waits.\n\n[2] Bob rows.\n\n[3] Rain falls.\n</Story>';
    const doc = docOf(TAG);
    const held = ['Alice waits.', 'Bob rows.', 'Rain falls.'].map((w) => hold(doc, w));
    disk(doc, TAG.replace('[2]', '[1.5] A gull calls.\n\n[2]'));
    expect(held.map((h) => h())).toEqual(['Alice waits.', 'Bob rows.', 'Rain falls.']);
  });
});

describe('several tags of one component', () => {
  const story = (words: string, id = '') => `<Story${id && ` id="${id}"`}>${words}</Story>`;
  const FERRY = 'The ferry leaves the pier at noon.';
  const HERON = 'Saltmarsh herons nest early.';

  it('each keep their own element when both change', () => {
    const doc = docOf(story(FERRY), story(MILL), story(HERON));
    const was = tagsIn(doc);
    disk(
      doc,
      story(FERRY.replace('noon', 'dusk')),
      story(MILL.replace('barley', 'rye')),
      story(HERON),
    );
    expect(places(doc, was)).toEqual([0, 1, 2]);
  });

  it('keep it when one between them is taken out, and one is added', () => {
    const doc = docOf(story(FERRY), story(MILL), story(HERON));
    const was = tagsIn(doc);
    disk(
      doc,
      story('Riverbend dock opens Sunday.'),
      story(FERRY.replace('noon', 'dusk')),
      story(HERON.replace('early', 'late')),
    );
    expect(places(doc, was)).toEqual([-1, 0, 2]);
  });

  it('with one source: the one that changed is the one patched', () => {
    const doc = docOf(story(FERRY), 'Between.', story(FERRY));
    const apart = tagsIn(doc);
    disk(doc, story(FERRY.replace('noon', 'dusk')), 'Between.', story(FERRY));
    expect(places(doc, apart)).toEqual([0, 1]);
    const side = docOf(story(FERRY), story(FERRY));
    const beside = tagsIn(side);
    disk(side, story(FERRY.replace('noon', 'dusk')), story(FERRY));
    expect(places(side, beside)).toEqual([0, 1]);
  });

  it('that change places never take each other’s element', () => {
    const doc = docOf(story(FERRY), story(MILL));
    const held = [hold(doc, FERRY), hold(doc, MILL)];
    disk(doc, story(MILL.replace('barley', 'rye')), story(FERRY.replace('noon', 'dusk')));
    const [ferry, mill] = held.map((h) => h());
    expect([null, FERRY.replace('noon', 'dusk')]).toContain(ferry);
    expect([null, MILL.replace('barley', 'rye')]).toContain(mill);
  });

  it('never take one with another id, however alike the words', () => {
    const doc = docOf(story(FERRY, 'ferry'));
    const was = tagsIn(doc);
    disk(doc, story(FERRY, 'mill'));
    expect(places(doc, was)).toEqual([-1]);
    const swap = docOf(story(FERRY, 'ferry'), story(MILL, 'mill'));
    const both = tagsIn(swap);
    disk(swap, story(MILL, 'ferry'), story(FERRY, 'mill'));
    expect(places(swap, both)).toEqual([0, 1]);
  });

  it('are replaced when it cannot be told which one the new text is', () => {
    const doc = docOf(story(`${FERRY} One.`), story(`${FERRY} Two.`));
    const was = tagsIn(doc);
    disk(doc, story(`${FERRY} Three.`));
    expect(places(doc, was)).toEqual([-1]);
  });
});

describe('a tag that is gone', () => {
  it.each([
    ['is taken out', ['Above.', 'Below.']],
    ['becomes another component', ['Above.', '<Step at="pier">Riverbend</Step>', 'Below.']],
    ['is another story, with no word the same', ['Above.', `<Story>${MILL}</Story>`, 'Below.']],
  ])('%s, and its element goes', (_name, next) => {
    const doc = docOf('Above.', '<Story>The ferry leaves the pier at noon.</Story>', 'Below.');
    const tag = tagWith(doc, 'ferry');
    disk(doc, ...next);
    expect(tagsIn(doc).includes(tag)).toBe(false);
  });

  it('moved past a paragraph that stayed, and changed, is a new one', () => {
    const doc = docOf(TOUR, 'Between.');
    const mill = hold(doc, MILL);
    disk(doc, 'Between.', TOUR.replace('noon', 'dusk'));
    expect(mill()).toBeNull();
  });
});

describe('pending suggestions', () => {
  it('in a paragraph beside the tag stay, and so does the tag', () => {
    const doc = docOf('Above.', TOUR, 'Below.');
    const tag = tagWith(doc, MILL);
    const para = doc.fragment.toArray().at(-1) as Y.XmlElement;
    (para.get(0) as Y.XmlText).insert(5, ' the weir', { suggestInsert: { sid: 's1' } });
    const waiting = new Y.XmlElement('paragraph');
    const words = new Y.XmlText();
    words.insert(0, 'All of it is proposed.', { suggestInsert: { sid: 's2' } });
    waiting.insert(0, [words]);
    doc.fragment.insert(2, [waiting]);
    applyMarkdownToFragment(
      doc.fragment,
      fileOf('Above, again.', TOUR.replace('noon', 'dusk'), 'Below.'),
      MDX,
    );
    const now = doc.fragment.toArray();
    expect([tag, waiting, para].map((b) => now.includes(b))).toEqual([true, true, true]);
    expect(serializeFragmentToMarkdown(doc.fragment)).toContain(TOUR.replace('noon', 'dusk'));
  });

  it('inside the tag: the tag is replaced with the file’s text', () => {
    const doc = docOf(TOUR);
    const tag = tagWith(doc, MILL);
    (tag.get(0) as Y.XmlText).insert(30, 'draft ', { suggestInsert: { sid: 's1' } });
    disk(doc, TOUR.replace('noon', 'dusk'));
    expect(places(doc, [tag])).toEqual([-1]);
  });
});

/** A repeatable stream of numbers from 0 up to `n`. */
function rolls(seed: number): (n: number) => number {
  let s = seed;
  return (n) => {
    s = (Math.imul(s ^ (s >>> 15), 2246822519) + 0x9e3779b9) | 0;
    return ((s ^ (s >>> 13)) >>> 0) % n;
  };
}

describe('any change to a file of tags', () => {
  const WORDS =
    'harbor ferry pier heron mill barley dock gull tide lamp rope oar sail reed weir quay'.split(
      ' ',
    );

  it('leaves the doc saying what the file says, and no range on another step', () => {
    let kept = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const roll = rolls(seed);
      const words = (n: number) =>
        Array.from({ length: n }, () => WORDS[roll(WORDS.length)]).join(' ');
      let made = 0;
      /** A step nobody else's words can be taken for: `mark` is never edited. */
      const newStep = () => ({ mark: `mark${++made}q`, words: words(roll(8)) });
      type Step = ReturnType<typeof newStep>;
      const newStory = () => ({ steps: Array.from({ length: 1 + roll(4) }, newStep) });
      const ids = roll(2) === 0;
      let nth = 0;
      const start = Array.from({ length: 1 + roll(3) }, () => ({ ...newStory(), id: ++nth }));
      const write = (stories: typeof start) =>
        stories.flatMap((s, i) => [
          ...(roll(3) === 0 ? [`Paragraph ${words(2)} ${i}.`] : []),
          `<Story${ids ? ` id="s${s.id}"` : ''}>\n${s.steps
            .map((p: Step) => `<Step>\n${p.mark} ${p.words}\n</Step>`)
            .join('\n')}\n</Story>`,
        ]);
      const doc = docOf(...write(start));
      const held = start.flatMap((s) =>
        s.steps.map((p) => ({
          mark: p.mark,
          read: hold(doc, `\n${p.mark} ${p.words}\n`, p.mark),
        })),
      );
      const next = structuredClone(start);
      for (let k = 0; k <= roll(4); k++) {
        const story = next[roll(next.length)];
        if (!story) break;
        const at = roll(story.steps.length);
        const step = story.steps[at];
        const what = roll(6);
        if (what === 0) story.steps.splice(at, 0, newStep());
        else if (what === 1 && story.steps.length > 1) story.steps.splice(at, 1);
        else if (what === 2 && step) step.words = `${words(1)} ${step.words}`;
        else if (what === 3 && step) step.words = words(roll(6));
        else if (what === 4) story.steps.reverse();
        else if (next.length > 1) next.push(...next.splice(0, 1));
      }
      disk(doc, ...write(next));
      const now = tagsIn(doc).map(textOf).join('\n');
      for (const { mark, read } of held) {
        const text = read();
        const marks = text?.match(/mark\d+q/g) ?? [];
        // Its own words, or none: never another step's.
        expect(marks.length === 0 || (marks.length === 1 && marks[0] === mark), `${seed}`).toBe(
          true,
        );
        if (marks.length > 0) kept++;
        if (marks.length > 0) expect(now).toContain(text);
      }
    }
    // The control: most ranges were kept, so the check above read something.
    expect(kept).toBeGreaterThan(600);
  });
});
