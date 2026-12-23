/**
 * Applying a file to a doc builds text for the blocks that changed, and what
 * it inserts is what a parse of the whole file would have put there.
 *
 * A reload used to parse the whole file again to get the blocks to insert, so
 * one changed line in a 600 KB file cost hundreds of megabytes for a moment.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { LCS_CELL_BUDGET } from '../src/lcs.ts';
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

afterEach(() => vi.restoreAllMocks());

/** How many texts `run` builds from markdown: each one is filled once. A
 *  text past `limit` throws, as a parse that runs out of memory would. */
function textsBuilt(run: () => void, limit = Number.POSITIVE_INFINITY): number {
  const own = Object.getOwnPropertyDescriptor(Y.XmlText.prototype, 'applyDelta');
  const fill = Y.XmlText.prototype.applyDelta;
  const filled = new Set<Y.XmlText>();
  Y.XmlText.prototype.applyDelta = function (this: Y.XmlText, ...args) {
    filled.add(this);
    if (filled.size > limit) throw new Error('out of memory');
    return fill.apply(this, args);
  };
  try {
    run();
  } finally {
    // The method is inherited: put back what was there, not a copy of it.
    if (own) Object.defineProperty(Y.XmlText.prototype, 'applyDelta', own);
    else Reflect.deleteProperty(Y.XmlText.prototype, 'applyDelta');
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

  /** One block more than the diff can compare: the whole doc is replaced. */
  const PAST_BUDGET = Math.floor(Math.sqrt(LCS_CELL_BUDGET)) + 1;
  const many = (word: string) =>
    Array.from({ length: PAST_BUDGET }, (_, i) => `${word}${i}`).join('\n\n');

  it('replaces a doc too large to compare with what a whole parse holds', () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fragment = docOf(many('a'));
    expect(applyMarkdownToFragment(fragment, many('b'))).toBe(true);
    // The control: this really is the replace, not the diff.
    expect(warned.mock.calls.flat().join()).toContain('exceeds the diff budget');
    expect(shape(fragment)).toEqual(shape(docOf(many('b'))));
  });

  it('leaves the doc as it was when a block to insert cannot be built', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const [before, after, texts] of [
      ['Alice.\n\nBob.', 'Alice.\n\nHarborlight.', 2],
      [many('a'), many('b'), PAST_BUDGET],
    ] as Array<[string, string, number]>) {
      const fragment = docOf(before);
      const held = shape(fragment);
      // The parse that reads the file passes; the first block after it throws.
      expect(() => textsBuilt(() => applyMarkdownToFragment(fragment, after), texts)).toThrow(
        'out of memory',
      );
      expect(shape(fragment)).toEqual(held);
    }
  });
});
