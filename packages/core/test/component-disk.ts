/** A doc of component tags whose file changes: what the component-from-disk
 *  tests share. */
import { expect } from 'vitest';
import * as Y from 'yjs';
import {
  applyMarkdownToFragment,
  getProseFragment,
  parseMarkdownBlocks,
  serializeFragmentToMarkdown,
} from '../src/prose.ts';

export const MDX = { mdx: true };
const IMPORT = "import Story from './parts/story.tsx'\nimport Step from './parts/step.tsx'";

interface Doc {
  ydoc: Y.Doc;
  fragment: Y.XmlFragment;
}

export function docOf(...blocks: string[]): Doc {
  const ydoc = new Y.Doc();
  const fragment = getProseFragment(ydoc);
  fragment.push(parseMarkdownBlocks(fileOf(...blocks), MDX));
  return { ydoc, fragment };
}

export const fileOf = (...blocks: string[]) =>
  `${['# Riverbend', IMPORT, ...blocks].join('\n\n')}\n`;

export const textOf = (el: Y.XmlElement) => (el.get(0) as Y.XmlText).toString();
export const tagsIn = ({ fragment }: Doc) =>
  fragment
    .toArray()
    .filter(
      (b): b is Y.XmlElement =>
        b instanceof Y.XmlElement && b.nodeName === 'codeBlock' && textOf(b).startsWith('<'),
    );
/** Where each tag now in the doc stood in `was`; -1 for a new element. */
export const places = (doc: Doc, was: Y.XmlElement[]) => tagsIn(doc).map((t) => was.indexOf(t));
/** The one tag whose source holds `words`. */
export function tagWith(doc: Doc, words: string): Y.XmlElement {
  const found = tagsIn(doc).filter((t) => textOf(t).includes(words));
  expect(found).toHaveLength(1);
  return found[0] as Y.XmlElement;
}

/** `words` of the tag that holds them, held as a component holds a range: by
 *  the characters just outside. Null once its place is gone. */
export function hold(doc: Doc, words: string, inTag = words): () => string | null {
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
export function disk(doc: Doc, ...blocks: string[]): void {
  applyMarkdownToFragment(doc.fragment, fileOf(...blocks), MDX);
  expect(serializeFragmentToMarkdown(doc.fragment)).toBe(
    serializeFragmentToMarkdown(docOf(...blocks).fragment),
  );
}
