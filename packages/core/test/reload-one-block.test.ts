/**
 * Applying a file to a doc builds text for the blocks that changed, and what
 * it inserts is what a parse of the whole file would have put there.
 *
 * A reload used to parse the whole file again to get the blocks to insert, so
 * one changed line in a 600 KB file cost hundreds of megabytes for a moment.
 */
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  type MarkdownParseOptions,
  applyMarkdownToFragment,
  getProseFragment,
  parseMarkdownBlocks,
} from '../src/prose.ts';

function docOf(markdown: string, opts?: MarkdownParseOptions): Y.XmlFragment {
  const fragment = getProseFragment(new Y.Doc());
  fragment.push(parseMarkdownBlocks(markdown, opts));
  return fragment;
}

/** How many texts `run` builds from markdown: each one is filled once. */
function textsBuilt(run: () => void): number {
  const fill = Y.XmlText.prototype.applyDelta;
  const filled = new Set<Y.XmlText>();
  Y.XmlText.prototype.applyDelta = function (this: Y.XmlText, ...args) {
    filled.add(this);
    return fill.apply(this, args);
  };
  try {
    run();
  } finally {
    Y.XmlText.prototype.applyDelta = fill;
  }
  return filled.size;
}

/** Everything a node holds: name, attributes with their types, text, marks. */
function shape(node: unknown): unknown {
  if (node instanceof Y.XmlText) return node.toDelta();
  if (node instanceof Y.XmlElement)
    return { name: node.nodeName, attrs: node.getAttributes(), kids: node.toArray().map(shape) };
  return (node as Y.XmlFragment).toArray().map(shape);
}

/** Blocks whose reading depends on where they sit or on the lines after them. */
const EVERY_KIND = [
  '---\ntitle: Harborlight\nowner: Alice\n---',
  '# Riverbend\n## Saltmarsh',
  'Alice reads the **tide *chart* at** noon,\nand `Bob` writes it\\\non the next line.',
  '---',
  'Between two rules.',
  '---',
  '- one\n  - nested\n\n    a second paragraph\n\n- two\n  ```ts\n  const tide = 1;\n  ```\n1. ordered\n2. next',
  '> quoted\n> on two lines',
  '> ---\n> - a list in a quote\n>\n> after it',
  '| Hour | Tide |\n| --- | --- |\n| 1 | a<br>b |',
  '![chart](https://example.com/a_b.png "Tide")',
  '$$\nx_1 + y\n$$',
  '```mermaid\ngraph TD\n\n- not a list\n```',
  '{{# tides }}\nline one\nline two\n{{/ tides }}',
  '   ### indented heading',
  '##   ',
  '```\na fence nobody closed\n\n# still code',
].join('\n\n');

const MDX = [
  'import Chart from "./chart"',
  'Alice reads it.',
  '<Chart\n  tide="high"\n/>',
  '{/* a note */}',
  '<Chart /> and more words',
].join('\n\n');

describe('applyMarkdownToFragment', () => {
  for (const [name, markdown, opts] of [
    ['every kind of block', EVERY_KIND, undefined],
    ['CRLF line endings', EVERY_KIND.replaceAll('\n', '\r\n'), undefined],
    ['.mdx components', MDX, { mdx: true }],
    ['the same text outside .mdx', MDX, undefined],
  ] as Array<[string, string, MarkdownParseOptions | undefined]>) {
    it(`inserts what a whole parse holds: ${name}`, () => {
      const whole = shape(docOf(markdown, opts));
      const fresh = docOf('Nothing the file has.');
      expect(applyMarkdownToFragment(fresh, markdown, opts)).toBe(true);
      expect(shape(fresh)).toEqual(whole);
      // Each block alone is put back among blocks that stayed.
      const count = (whole as unknown[]).length;
      for (let i = 0; i < count; i++) {
        const missing = docOf(markdown, opts);
        missing.delete(i, 1);
        const stayed = missing.toArray();
        applyMarkdownToFragment(missing, markdown, opts);
        expect(shape(missing)).toEqual(whole);
        expect(stayed.filter((b) => !missing.toArray().includes(b))).toEqual([]);
      }
    });
  }

  it('builds the text of a file once, plus the blocks that changed', () => {
    const lines = Array.from({ length: 200 }, (_, i) => `Alice reads tide chart ${i}.`);
    const fragment = docOf(lines.join('\n\n'));
    const after = lines.map((l, i) => (i === 120 ? `Bob, not ${l}` : l)).join('\n\n');
    // 200 to compare with, 1 to insert. A second parse of the file makes 400.
    expect(textsBuilt(() => applyMarkdownToFragment(fragment, after))).toBe(201);
    expect(shape(fragment)).toEqual(shape(docOf(after)));
  });
});
